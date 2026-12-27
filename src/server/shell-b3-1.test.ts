// PA7, UX4, UX5: deterministic Chrome checks for focus restoration across sheets, phone/desktop
// action menus, Rename, Bin, Forward navigation, and Don't allow.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "shell-b3-1.test.ts: CI has no Chrome");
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
      expect(await p.evaluate<boolean>(`document.activeElement !== document.body && document.activeElement !== document.documentElement`)).toBe(true);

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
      expect(await clickWhen(p, `document.querySelector(".open-surface .explorer-back")`)).toBe(true);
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
        expect(await p.until(`location.pathname.startsWith("/atoms")`)).toBe(true);
        await p.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Sites")?.focus()`);
        expect(await p.evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`)).toBe("Sites");
        await p.evaluate(`history.back()`);
        expect(await p.until(`location.pathname.startsWith("${path}") && document.activeElement?.getAttribute("data-entry-id") === "${shownId}"`)).toBe(true);
      }

      // Opposite case: when the user moves focus to another control during a held Back transition, focus stays there.
      const { identifier: holdId } = (await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__holdSettingsBack = false;
          window.__releaseSettingsBack = null;
          const orig = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__holdSettingsBack && u.includes("/api/v1/me/prefs")) {
              window.__holdSettingsBack = false;
              await new Promise(r => { window.__releaseSettingsBack = r; });
            }
            return orig(input, init);
          };
        })();`,
      })) as { identifier: string };
      try {
        await p.go(`${origin}/settings`);
        expect(await p.until(`document.querySelector(".ld-entry[aria-current]") !== null`)).toBe(true);
        expect(await clickWhen(p, `[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Atoms")`)).toBe(true);
        expect(await p.until(`location.pathname.startsWith("/atoms")`)).toBe(true);
        await p.evaluate(`window.__holdSettingsBack = true; [...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Sites")?.focus(); history.back();`);
        expect(await p.until(`location.pathname.startsWith("/settings")`)).toBe(true);
        // Move focus to Home in sidebar *after* navigation began.
        await p.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Home")?.focus()`);
        await p.evaluate(`window.__releaseSettingsBack?.()`);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        expect(await p.evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`)).toBe("Home");
      } finally {
        await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: holdId }).catch(() => {});
      }
    } finally {
      await p.close();
    }
  }, 60_000);
});

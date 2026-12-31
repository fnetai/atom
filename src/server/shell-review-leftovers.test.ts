// UX4, UX5, UX7: focus on the view switch, Try again, banners, a refused Load more.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Log } from "./serve";
import { digestOf, guardOf } from "./secrets";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, openChrome, pressFindKey, pressMouse, requireChromeInCi, resize, showPasswordSignIn, typeInPage, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const log: Log = { info: () => {}, error: () => {} };
const PASS = "pass-review-leftovers-test-2026-long";

type HeldView = "columns" | "list" | "tiles" | "explorer";

const VIEW_CHUNK_MARKERS: Record<HeldView, string> = {
  columns: "col-row-name",
  list: "atoms-list-pane",
  tiles: "atoms-tiles-grid",
  explorer: "explorer-tree-scrim",
};

interface LeftoverProxy {
  origin: string;
  port: number;
  setHoldChildren: (on: boolean) => void;
  releaseChildren: () => void;
  childrenHeld: () => number;
  setHoldViewChunk: (view: HeldView | null) => void;
  releaseViewChunk: () => void;
  viewChunksHeld: () => number;
  prefsPutCount: () => number;
  resetPrefsPuts: () => void;
  setRefuseMore: (on: boolean) => void;
  setFailOpenCount: (n: number) => void;
  openModes: () => string[];
  resetOpenModes: () => void;
  stop: () => void;
}

function makeLeftoverProxy(targetPort: () => number): LeftoverProxy {
  let holdChildren = false;
  const childWaiters: Array<() => void> = [];
  let holdViewChunk: HeldView | null = null;
  const viewChunkWaiters: Array<() => void> = [];
  let prefsPuts = 0;
  let refuseMore = false;
  let failOpenRemaining = 0;
  const modes: string[] = [];
  const wsRelays = new WeakMap<object, { upstream: WebSocket; queue: Array<string | Uint8Array> }>();

  const server = Bun.serve<{ url: string; headers: Record<string, string> }>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/api/v1/watch" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const headers: Record<string, string> = { host: `localhost:${server.port}` };
        for (const name of ["origin", "cookie", "sec-websocket-protocol"]) {
          const val = req.headers.get(name);
          if (val !== null) headers[name] = val;
        }
        const ok = srv.upgrade(req, { data: { url: `ws://127.0.0.1:${targetPort()}${url.pathname}${url.search}`, headers } });
        if (ok) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      }

      if (req.method === "GET" && /\/api\/v1\/atoms\/[^/]+\/children$/.test(url.pathname)) {
        if (refuseMore && url.searchParams.has("after")) {
          return Response.json({ error: "permission.denied", permission: "atom.list" }, { status: 403 });
        }
        if (holdChildren) {
          await new Promise<void>(resolve => childWaiters.push(resolve));
        }
      }

      if (req.method === "PUT" && url.pathname === "/api/v1/me/prefs") {
        prefsPuts++;
      }

      if (req.method === "POST" && /\/api\/v1\/apps\/[^/]+\/open$/.test(url.pathname)) {
        const text = await req.text();
        try {
          const body = JSON.parse(text) as { mode?: string };
          if (typeof body.mode === "string") modes.push(body.mode);
        } catch {}
        if (failOpenRemaining > 0) {
          failOpenRemaining--;
          return Response.json({ error: "server.failed" }, { status: 500 });
        }
        const upstream = new URL(`${url.pathname}${url.search}`, `http://127.0.0.1:${targetPort()}`);
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${server.port}`);
        return fetch(upstream, { method: req.method, headers, body: text, redirect: "manual" });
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
      if (holdViewChunk !== null && url.pathname.endsWith(".js")) {
        const marker = VIEW_CHUNK_MARKERS[holdViewChunk];
        const text = await res.clone().text();
        if (text.includes(marker) && !text.includes("segmented-btn")) {
          await new Promise<void>(resolve => viewChunkWaiters.push(resolve));
        }
      }
      return res;
    },
    websocket: {
      open(ws) {
        const { url, headers } = ws.data;
        const queue: Array<string | Uint8Array> = [];
        const upstream = new WebSocket(url, { headers });
        upstream.binaryType = "arraybuffer";
        wsRelays.set(ws, { upstream, queue });
        upstream.onopen = () => {
          for (const frame of queue.splice(0)) upstream.send(frame);
        };
        upstream.onmessage = ev => {
          if (typeof ev.data === "string") ws.send(ev.data);
          else if (ev.data instanceof ArrayBuffer) ws.send(new Uint8Array(ev.data));
        };
        upstream.onclose = ev => {
          const valid = ev.code >= 1000 && ev.code < 5000 && ev.code !== 1005 && ev.code !== 1006 && ev.code !== 1015;
          if (valid) ws.close(ev.code, ev.reason);
          else ws.close();
        };
        upstream.onerror = () => ws.close();
      },
      message(ws, msg) {
        const relay = wsRelays.get(ws);
        if (!relay) return;
        const payload = typeof msg === "string" ? msg : new Uint8Array(msg);
        if (relay.upstream.readyState === WebSocket.OPEN) relay.upstream.send(payload);
        else relay.queue.push(payload);
      },
      close(ws, code, reason) {
        const relay = wsRelays.get(ws);
        if (!relay) return;
        if (relay.upstream.readyState === WebSocket.OPEN || relay.upstream.readyState === WebSocket.CONNECTING) {
          const valid = code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 && code !== 1015;
          if (valid) relay.upstream.close(code, reason);
          else relay.upstream.close();
        }
        wsRelays.delete(ws);
      },
    },
  });

  const port = server.port!;
  return {
    origin: `http://localhost:${port}`,
    port,
    setHoldChildren: on => {
      holdChildren = on;
      if (!on) for (const fn of childWaiters.splice(0)) fn();
    },
    releaseChildren: () => {
      holdChildren = false;
      for (const fn of childWaiters.splice(0)) fn();
    },
    childrenHeld: () => childWaiters.length,
    setHoldViewChunk: view => {
      holdViewChunk = view;
      if (view === null) for (const fn of viewChunkWaiters.splice(0)) fn();
    },
    releaseViewChunk: () => {
      holdViewChunk = null;
      for (const fn of viewChunkWaiters.splice(0)) fn();
    },
    viewChunksHeld: () => viewChunkWaiters.length,
    prefsPutCount: () => prefsPuts,
    resetPrefsPuts: () => (prefsPuts = 0),
    setRefuseMore: on => (refuseMore = on),
    setFailOpenCount: n => (failOpenRemaining = n),
    openModes: () => [...modes],
    resetOpenModes: () => (modes.length = 0),
    stop: () => {
      for (const fn of childWaiters.splice(0)) fn();
      for (const fn of viewChunkWaiters.splice(0)) fn();
      server.stop(true);
    },
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    // timer-wait: polling interval waiting for proxy hold state
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const chrome = chromeOf();
describe("Chrome availability (review leftovers)", () => {
  test("Chrome is present in CI", () => {
    requireChromeInCi(chrome, "shell-review-leftovers.test.ts: Chrome is required in CI full tier");
  });
});

if (chrome !== null) {
  describe("review leftovers: switcher focus, edit retry, banner lead, and Load more refusal", () => {
    let atom: Started;
    let proxy: LeftoverProxy;
    let cookie = "";
    let guard = "";
    let userId = "";
    let dirId = "";
    let manyFolderId = "";
    let findFolderId = "";

    const apiReq = async (method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = {
        host: `localhost:${proxy.port}`,
        origin: proxy.origin,
        cookie,
        "x-atom-guard": guard,
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };

    const signIn = async (p: Page) => {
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
    };

    beforeAll(async () => {
      let targetPort = 0;
      proxy = makeLeftoverProxy(() => targetPort);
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
      userId = setupData.user.id;
      const sess = await atom.kernel.transaction(tx => makeSession(tx, setupData.user.id, "password"));
      cookie = `${atom.gate.cookie}=${sess.token}`;
      guard = guardOf(atom.gate.key, digestOf(sess.token));
      const meData = (await apiReq("GET", "/api/v1/me")).data as { directory: string };
      dirId = meData.directory;
      await apiReq("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "Alpha.txt", type: "atom.file.text", text: "a" } });
      const many = await apiReq("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "ManyItems", type: "atom.folder" } });
      manyFolderId = (many.data as { id: Id }).id;
      for (let i = 1; i <= 120; i++) {
        await atom.kernel.create({ parent_id: manyFolderId, doc: { name: `Item ${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: "x" } });
      }
      const findFolder = await apiReq("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "FindTargetFolder", type: "atom.folder" } });
      findFolderId = (findFolder.data as { id: Id }).id;
      await atom.kernel.create({ parent_id: findFolderId, doc: { name: "FindTargetChild.md", type: "atom.file.markdown", text: "# Hi\n" } });
      await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });
    }, 60_000);

    beforeEach(() => {
      proxy.setHoldChildren(false);
      proxy.setHoldViewChunk(null);
      proxy.resetPrefsPuts();
      proxy.setRefuseMore(false);
      proxy.setFailOpenCount(0);
      proxy.resetOpenModes();
    });

    afterAll(async () => {
      proxy?.stop();
      await atom?.stop();
    });

    test("UX4: view switcher keeps focus when focused while loading or switched by keyboard, while mouse switch focuses row", async () => {
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);

        // 1. Focus moved to the view switcher while a folder loads must NOT be stolen to the first row.
        proxy.setHoldChildren(true);
        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`Boolean(document.querySelector('.segmented-btn[data-view="tiles"]'))`)).toBe(true);
        await waitFor(() => proxy.childrenHeld() >= 1, "folder children held");
        await p.evaluate(`document.querySelector('.segmented-btn[data-view="tiles"]').focus()`);
        proxy.releaseChildren();
        expect(await p.until(`[...document.querySelectorAll('[role="row"]')].some(r => r.textContent?.includes("Alpha.txt"))`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await expectFocus(p, `document.activeElement === document.querySelector('.segmented-btn[data-view="tiles"]')`, {
          label: "View switcher kept focus after folder loaded",
        });

        // 2. Keyboard switch (Enter with text on Tiles from List) while folder load is held keeps focus after load finishes.
        proxy.setHoldChildren(true);
        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`document.querySelector('.segmented-btn[data-view="list"].active') !== null && Boolean(document.querySelector('.segmented-btn[data-view="tiles"]'))`)).toBe(true);
        await waitFor(() => proxy.childrenHeld() >= 1, "folder children held for keyboard switch");
        await p.evaluate(`document.querySelector('.segmented-btn[data-view="tiles"]').focus()`);
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        expect(await p.until(`document.querySelector('.segmented-btn[data-view="tiles"].active') !== null`)).toBe(true);
        proxy.releaseChildren();
        expect(await p.until(`[...document.querySelectorAll('[role="option"]')].some(r => r.textContent?.includes("Alpha.txt"))`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await expectFocus(p, `document.activeElement === document.querySelector('.segmented-btn[data-view="tiles"]')`, {
          label: "Keyboard switch kept focus on Tiles button after folder loaded",
        });

        // 3. Mouse switch to List still focuses a row in List.
        await pressMouse(p, `document.querySelector('.segmented-btn[data-view="list"]')`);
        expect(await p.until(`document.querySelector('.segmented-btn[data-view="list"].active') !== null`)).toBe(true);
        await expectFocus(p, `Boolean(document.activeElement?.closest('[role="row"], [role="grid"]'))`, {
          label: "Mouse switch moved focus into List",
        });
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });
      } finally {
        await p.close();
      }
    }, 60_000);

    test("UX5: Try again after a failed New note keeps mode: edit across three attempts", async () => {
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);

        proxy.setFailOpenCount(2);
        proxy.resetOpenModes();
        expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "New note")`)).toBe(true);
        expect(await p.until(`Boolean(document.querySelector("dialog[open] input"))`)).toBe(true);
        await p.evaluate(`(() => {
          const el = document.querySelector("dialog[open] input");
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "RetryNote.md");
          el.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await p.evaluate(`document.querySelector("dialog[open] .button.primary").click()`);

        // 1st failure -> press Try again.
        expect(await clickWhen(p, `document.querySelector(".main .banner.failure button")`)).toBe(true);

        // 2nd failure -> press Try again again (3rd attempt).
        expect(await clickWhen(p, `document.querySelector(".main .banner.failure button")`)).toBe(true);

        // 3rd attempt opens in edit mode!
        expect(await p.until(`Boolean(document.querySelector("iframe.app-frame"))`)).toBe(true);
        expect(proxy.openModes()).toEqual(["edit", "edit", "edit"]);
      } finally {
        await p.close();
      }
    }, 60_000);

    test("UX5: Load more 403 refusal is announced politely once without a failure Banner", async () => {
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await p.go(`${proxy.origin}/atoms/${manyFolderId}`);
        expect(await p.until(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Load more")`)).toBe(true);

        proxy.setRefuseMore(true);
        await p.evaluate(`(() => {
          window.__saidList = [];
          const box = document.querySelector(".shell-said");
          if (box) {
            window.__saidObs = new MutationObserver(() => {
              const t = box.textContent?.trim() ?? "";
              if (t) window.__saidList.push(t);
            });
            window.__saidObs.observe(box, { childList: true, subtree: true, characterData: true });
          }
        })()`);
        expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Load more")`)).toBe(true);
        expect(await p.until(`document.body.textContent?.includes("You may not do that here") === true`)).toBe(true);
        expect(await p.evaluate<boolean>(`document.querySelector(".main .banner.failure") === null`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const after = await p.evaluate<{ matches: number; onListOrTitle: boolean }>(`(() => {
          window.__saidObs?.disconnect();
          const matches = (window.__saidList ?? []).filter(t => t.includes("You may not do that here")).length;
          return {
            matches,
            onListOrTitle: document.activeElement?.matches('.main [role="grid"], .main [role="listbox"], .main [role="tree"], h1, .top-bar-title') === true,
          };
        })()`);
        expect(after.matches).toBe(1);
        expect(after.onListOrTitle).toBe(true);
      } finally {
        await p.close();
      }
    }, 60_000);

    test("UX4: keyboard view switch followed by ⌘K to a folder moves focus to its title in every view", async () => {
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);

        for (const view of ["columns", "list", "tiles", "explorer"] as const) {
          const startView = view === "explorer" ? "list" : "explorer";
          await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: startView });
          await p.go(`${proxy.origin}/atoms`);
          expect(await p.until(`document.querySelector('.segmented-btn[data-view="${view}"]') !== null && document.querySelector('.segmented-btn[data-view="${startView}"].active') !== null`)).toBe(true);
          await p.evaluate(`document.querySelector('.segmented-btn[data-view="${view}"]').focus()`);
          await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
          await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
          expect(await p.until(`document.querySelector('.segmented-btn[data-view="${view}"].active') !== null`)).toBe(true);
          await expectFocus(p, `document.activeElement === document.querySelector('.segmented-btn[data-view="${view}"]')`, {
            label: `Keyboard switch kept focus on ${view} before ⌘K`,
          });

          await pressFindKey(p);
          expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
          await typeInPage(p, "FindTargetFolder");
          expect(
            await p.until(`(() => {
              const input = document.querySelector(".find-input");
              const id = input?.getAttribute("aria-activedescendant");
              const opt = id ? document.getElementById(id) : null;
              return Boolean(opt?.textContent?.includes("FindTargetFolder"));
            })()`),
          ).toBe(true);
          await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
          await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
          expect(await p.until(`location.pathname === ${JSON.stringify(`/atoms/${findFolderId}`)} && document.querySelector(".find-box") === null`)).toBe(true);

          const focusSel = `h1.top-bar-title`;
          await expectFocus(
            p,
            `document.activeElement?.matches(${JSON.stringify(focusSel)}) === true && document.activeElement?.textContent?.includes("FindTargetFolder") === true`,
            {
              label: `⌘K after keyboard switch to ${view} moved focus to FindTargetFolder title`,
            },
          );
        }
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });
      } finally {
        await p.close();
      }
    }, 60_000);

    test("UX4: opening and escaping a menu while a slow folder loads does not steal focus from the toolbar", async () => {
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });

        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`[...document.querySelectorAll('[role="row"]')].some(r => r.textContent?.includes("ManyItems"))`)).toBe(true);

        // Enter ManyItems via Enter while children load is held -> old row origin disconnects with pendingFocusChosen armed.
        proxy.setHoldChildren(true);
        await p.evaluate(`[...document.querySelectorAll('[role="row"]')].find(r => r.textContent?.includes("ManyItems"))?.focus()`);
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        await waitFor(() => proxy.childrenHeld() >= 1, "ManyItems children held");

        // Person puts focus on the view switch, then opens and Escapes the More menu while the folder still loads.
        expect(await p.until(`Boolean(document.querySelector('.segmented-btn[data-view="tiles"]'))`)).toBe(true);
        await p.evaluate(`document.querySelector('.segmented-btn[data-view="tiles"]').focus()`);
        expect(await clickWhen(p, `document.querySelector('button.atoms-tool-btn[aria-label="More"]')`)).toBe(true);
        expect(await p.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await p.until(`document.querySelector(".atom-menu") === null`)).toBe(true);
        await expectFocus(
          p,
          `document.activeElement?.matches('button.atoms-tool-btn[aria-label="More"], .segmented-btn[data-view="tiles"]') === true`,
          { label: "Escape from More menu returned focus to toolbar" },
        );
        const keptSelector = await p.evaluate<string>(
          `document.activeElement?.matches('button.atoms-tool-btn[aria-label="More"]') ? 'button.atoms-tool-btn[aria-label="More"]' : '.segmented-btn[data-view="tiles"]'`,
        );

        // Release the slow folder load -> focus must STAY on the toolbar button (not stolen to Item 001.txt).
        proxy.releaseChildren();
        expect(await p.until(`[...document.querySelectorAll('[role="row"]')].some(r => r.textContent?.includes("Item 001.txt"))`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await expectFocus(p, `document.activeElement === document.querySelector(${JSON.stringify(keptSelector)})`, {
          label: "Toolbar button kept focus after More menu Escape and slow folder load completed",
        });
      } finally {
        await p.close();
      }
    }, 60_000);
    test("UX4: leaving Focus from the menu with its parent folder held lets the chosen row take focus", async () => {
      const p = await openChrome(chrome);
      try {
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });

        await p.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(manyFolderId)}, ${JSON.stringify(userId)}]))`);
        await p.go(`${proxy.origin}/atoms/${manyFolderId}`);
        expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null && document.querySelector('.segmented-btn[data-view="tiles"]') !== null && document.querySelector(".focus-title-btn") !== null`)).toBe(true);
        // Focus the Tiles view switch so Popover API remembers it as previouslyFocusedElement.
        await p.evaluate(`document.querySelector('.segmented-btn[data-view="tiles"]').focus()`);
        expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`)).toBe(true);
        expect(await p.until(`[...document.querySelectorAll('.atom-menu [role="menuitem"]')].some(e => e.textContent?.trim() === "Show in My Atoms")`)).toBe(true);

        proxy.setHoldChildren(true);
        expect(await clickWhen(p, `[...document.querySelectorAll('.atom-menu [role="menuitem"]')].find(e => e.textContent?.trim() === "Show in My Atoms")`)).toBe(true);
        await waitFor(() => proxy.childrenHeld() >= 1, "parent folder children held after Show in My Atoms");
        expect(await p.until(`document.querySelector(".side-bar") !== null && document.querySelector(".atom-menu") === null`)).toBe(true);

        proxy.releaseChildren();
        expect(await p.until(`document.querySelector('[data-list-id="${manyFolderId}"]') !== null`)).toBe(true);
        await expectFocus(p, `document.activeElement?.matches('[data-list-id="${manyFolderId}"]') === true`, {
          label: "ManyItems row focused after Show in My Atoms menu closed with held folder",
        });
      } finally {
        await p.evaluate(`sessionStorage.removeItem("atom.focus")`).catch(() => {});
        await p.close();
      }
    }, 60_000);

    test("UX4: waiting-bar swap keeps view switcher focus in the same commit across all four views", async () => {
      const p = await openChrome(chrome);
      try {
        await p.send("Network.enable");
        await p.send("Network.setCacheDisabled", { cacheDisabled: true });
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);

        for (const [view, targetView] of [
          ["list", "tiles"],
          ["tiles", "list"],
          ["columns", "tiles"],
          ["explorer", "tiles"],
        ] as const) {
          await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: view });
          proxy.setHoldChildren(true);
          proxy.setHoldViewChunk(view);
          await p.go(`${proxy.origin}/atoms`);
          expect([
            view,
            await p.until(`document.querySelector(".main .atoms-view-waiting") !== null && Boolean(document.querySelector('.segmented-btn[data-view="${targetView}"]'))`),
          ]).toEqual([view, true]);
          await waitFor(() => proxy.childrenHeld() >= 1, `${view} children held`);
          await waitFor(() => proxy.viewChunksHeld() >= 1, `${view} chunk held`);

          await p.evaluate(`(() => {
            const btn = document.querySelector('.segmented-btn[data-view="${targetView}"]');
            window.__oldWaitingBtn = btn;
            window.__swapSawBody = false;
            const obs = new MutationObserver(() => {
              if (document.querySelector(".main .atoms-view-waiting") === null) {
                if (document.activeElement === document.body || document.activeElement === document.documentElement) {
                  window.__swapSawBody = true;
                }
                obs.disconnect();
              }
            });
            obs.observe(document, { childList: true, subtree: true });
            btn.focus();
          })()`);

          proxy.releaseViewChunk();
          expect([view, await p.until(`document.querySelector(".main .atoms-view-waiting") === null`)]).toEqual([view, true]);
          const afterSwap = await p.evaluate<{ same: boolean; connected: boolean; sawBody: boolean; activeView: string | null; activeTag: string | null }>(`({
            same: window.__oldWaitingBtn === document.querySelector('.segmented-btn[data-view="${targetView}"]'),
            connected: Boolean(window.__oldWaitingBtn?.isConnected),
            sawBody: window.__swapSawBody === true,
            activeView: document.activeElement?.getAttribute("data-view") ?? null,
            activeTag: document.activeElement?.tagName ?? null,
          })`);
          expect([view, afterSwap.same, afterSwap.connected, afterSwap.sawBody, afterSwap.activeView]).toEqual([
            view,
            false,
            false,
            false,
            targetView,
          ]);

          proxy.releaseChildren();
          expect([view, await p.until(`document.body.textContent?.includes("Alpha.txt") === true`)]).toEqual([view, true]);
          await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          await expectFocus(p, `document.activeElement === document.querySelector('.segmented-btn[data-view="${targetView}"]')`, {
            label: `Waiting-bar swap for ${view} kept focus on ${targetView} after folder loaded`,
          });
        }
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });
      } finally {
        await p.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
        await p.close();
      }
    }, 60_000);

    test("UX4: waiting-bar swap keeps breadcrumb and title focus while list chunk and folder load", async () => {
      const p = await openChrome(chrome);
      try {
        await p.send("Network.enable");
        await p.send("Network.setCacheDisabled", { cacheDisabled: true });
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });

        // 1. Breadcrumb focus survives the waiting-bar swap.
        proxy.setHoldChildren(true);
        proxy.setHoldViewChunk("list");
        await p.go(`${proxy.origin}/atoms/${findFolderId}`);
        expect(
          await p.until(
            `document.querySelector(".main .atoms-view-waiting") !== null && Boolean(document.querySelector('.main .crumbs button.crumb[data-crumb-id="${dirId}"]'))`,
          ),
        ).toBe(true);
        await waitFor(() => proxy.childrenHeld() >= 1, "findFolder children held for breadcrumb");
        await waitFor(() => proxy.viewChunksHeld() >= 1, "list chunk held for breadcrumb");
        await p.evaluate(`(() => {
          const crumb = document.querySelector('.main .crumbs button.crumb[data-crumb-id="${dirId}"]');
          window.__oldCrumb = crumb;
          crumb.focus();
        })()`);

        proxy.releaseViewChunk();
        expect(await p.until(`document.querySelector(".main .atoms-view-waiting") === null`)).toBe(true);
        expect(
          await p.evaluate(`({
            same: window.__oldCrumb === document.querySelector('.main .crumbs button.crumb[data-crumb-id="${dirId}"]'),
            isCrumb: document.activeElement?.getAttribute("data-crumb-id") === "${dirId}",
          })`),
        ).toEqual({ same: false, isCrumb: true });

        proxy.releaseChildren();
        expect(await p.until(`document.body.textContent?.includes("FindTargetChild.md") === true`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await expectFocus(p, `document.activeElement === document.querySelector('.main .crumbs button.crumb[data-crumb-id="${dirId}"]')`, {
          label: "Breadcrumb kept focus across waiting-bar swap and folder load",
        });

        // 2. Title focus (arriving via ⌘K) survives the waiting-bar swap.
        await p.go(`${proxy.origin}/`);
        expect(await p.until(`Boolean(document.querySelector(".home-title"))`)).toBe(true);
        proxy.setHoldChildren(true);
        proxy.setHoldViewChunk("list");
        await pressFindKey(p);
        expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
        await typeInPage(p, "FindTargetFolder");
        expect(
          await p.until(`(() => {
            const input = document.querySelector(".find-input");
            const id = input?.getAttribute("aria-activedescendant");
            const opt = id ? document.getElementById(id) : null;
            return Boolean(opt?.textContent?.includes("FindTargetFolder"));
          })()`),
        ).toBe(true);
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        expect(await p.until(`location.pathname === "/atoms/${findFolderId}" && document.querySelector(".main .atoms-view-waiting") !== null && Boolean(document.querySelector(".main h1.top-bar-title"))`)).toBe(true);
        await waitFor(() => proxy.childrenHeld() >= 1, "findFolder children held for title");
        await waitFor(() => proxy.viewChunksHeld() >= 1, "list chunk held for title");
        await p.evaluate(`document.querySelector(".main h1.top-bar-title").focus()`);
        proxy.releaseViewChunk();
        expect(await p.until(`document.querySelector(".main .atoms-view-waiting") === null`)).toBe(true);
        proxy.releaseChildren();
        expect(await p.until(`document.body.textContent?.includes("FindTargetChild.md") === true`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await expectFocus(
          p,
          `document.activeElement?.matches("h1.top-bar-title") === true && document.activeElement?.textContent?.includes("FindTargetFolder") === true`,
          { label: "Title kept focus across waiting-bar swap and folder load" },
        );
      } finally {
        await p.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
        await p.close();
      }
    }, 60_000);

    test("UX4: Enter on Tiles in the waiting bar works before or right after the swap, once, keeping focus", async () => {
      const p = await openChrome(chrome);
      try {
        await p.send("Network.enable");
        await p.send("Network.setCacheDisabled", { cacheDisabled: true });
        await p.go(proxy.origin);
        await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientHeight === 800`);
        await signIn(p);
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });

        // 1. Enter pressed while the waiting bar is still mounted.
        proxy.setHoldChildren(true);
        proxy.setHoldViewChunk("list");
        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`document.querySelector(".main .atoms-view-waiting") !== null && Boolean(document.querySelector('.segmented-btn[data-view="tiles"]'))`)).toBe(true);
        await waitFor(() => proxy.childrenHeld() >= 1, "children held for waiting-bar Enter");
        await waitFor(() => proxy.viewChunksHeld() >= 1, "list chunk held for waiting-bar Enter");

        proxy.resetPrefsPuts();
        await p.evaluate(`document.querySelector('.segmented-btn[data-view="tiles"]').focus()`);
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        expect(await p.until(`document.querySelector('.segmented-btn[data-view="tiles"].active') !== null`)).toBe(true);

        proxy.releaseViewChunk();
        proxy.releaseChildren();
        expect(await p.until(`[...document.querySelectorAll('[role="option"]')].some(r => r.textContent?.includes("Alpha.txt"))`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        expect(proxy.prefsPutCount()).toBe(1);
        await expectFocus(p, `document.activeElement === document.querySelector('.segmented-btn[data-view="tiles"]')`, {
          label: "Enter on Tiles in waiting bar switched once and kept focus",
        });

        // 2. Focus on Tiles in the waiting bar, then the bar swaps, then Enter arrives (must not be lost on body).
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });
        proxy.setHoldChildren(true);
        proxy.setHoldViewChunk("list");
        await p.go(`${proxy.origin}/atoms`);
        expect(await p.until(`document.querySelector(".main .atoms-view-waiting") !== null && Boolean(document.querySelector('.segmented-btn[data-view="tiles"]'))`)).toBe(true);
        await waitFor(() => proxy.childrenHeld() >= 1, "children held for post-swap Enter");
        await waitFor(() => proxy.viewChunksHeld() >= 1, "list chunk held for post-swap Enter");

        proxy.resetPrefsPuts();
        await p.evaluate(`(() => {
          const btn = document.querySelector('.segmented-btn[data-view="tiles"]');
          window.__oldEnterBtn = btn;
          btn.focus();
        })()`);
        proxy.releaseViewChunk();
        expect(await p.until(`document.querySelector(".main .atoms-view-waiting") === null`)).toBe(true);
        expect(await p.evaluate<boolean>(`window.__oldEnterBtn?.isConnected === false`)).toBe(true);

        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        expect(await p.until(`document.querySelector('.segmented-btn[data-view="tiles"].active') !== null`)).toBe(true);

        proxy.releaseChildren();
        expect(await p.until(`[...document.querySelectorAll('[role="option"]')].some(r => r.textContent?.includes("Alpha.txt"))`)).toBe(true);
        await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        expect(proxy.prefsPutCount()).toBe(1);
        await expectFocus(p, `document.activeElement === document.querySelector('.segmented-btn[data-view="tiles"]')`, {
          label: "Enter right after waiting-bar swap switched once and kept focus",
        });
        await apiReq("PUT", "/api/v1/me/prefs", { atoms_view: "list" });
      } finally {
        await p.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
        await p.close();
      }
    }, 60_000);
  });
}

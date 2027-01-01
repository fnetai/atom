// FL2, FL19: verifies choices sent just before a reload survive a stale `GET /api/v1/me/prefs`
// via per-user `sessionStorage`, clear once the server confirms the same value, reject malformed
// or other-user entries, and clear unconditionally on sign-out.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, nextFrames, openChrome, requireChromeInCi, resize, showPasswordSignIn, signOut, type Page } from "./testing/chrome";
import { installShellGlobals } from "./testing/shell-globals";
import { testSettings } from "./testing/settings";

const USER_A = "AdaUser12345";
const USER_B = "BeaUser12345";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe("prefs reload persistence (unit)", () => {
  test("keeps pending choice over stale GET, clears when confirmed, isolates per user, rejects junk, and clears on sign-out", async () => {
    const storage = makeMemoryStorage();
    const listeners = new Map<string, Array<() => void>>();
    const origFetch = globalThis.fetch;
    const origSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    const origLocation = (globalThis as { location?: unknown }).location;
    const origHistory = (globalThis as { history?: unknown }).history;

    let getBody: Record<string, unknown> = {
      show_system_atoms: false,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    };
    let resolvePut!: (res: Response) => void;
    let holdPut = false;
    const restoreGlobals = installShellGlobals({
      window: {
        matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
        addEventListener: (t: string, fn: () => void) => {
          const arr = listeners.get(t) ?? [];
          arr.push(fn);
          listeners.set(t, arr);
        },
        removeEventListener() {},
        location: { origin: "http://localhost:4280", pathname: "/atoms", search: "" },
      },
      document: {
        body: { tagName: "BODY" },
        documentElement: { tagName: "HTML" },
        hidden: false,
        activeElement: null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
    });
    Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true, writable: true });
    (globalThis as { location?: unknown }).location = { origin: "http://localhost:4280", pathname: "/atoms", search: "" };
    (globalThis as { history?: unknown }).history = { state: null, pushState() {}, replaceState() {} };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/v1/me/prefs") && init?.method === "PUT") {
        if (holdPut) {
          return await new Promise<Response>(res => {
            resolvePut = res;
          });
        }
        return new Response(JSON.stringify(getBody), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/v1/me/prefs")) {
        return new Response(JSON.stringify(getBody), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const statePath = "../shell/state";
      const announcePath = "../shell/announce";
      const prefsPath = "../shell/prefs";
      const state = (await import(statePath)) as { me: { value: { id: string; name: string; directory: string | null } | null } };
      const announce = (await import(announcePath)) as { runSignOutClean?: () => void };
      const prefs = (await import(prefsPath)) as {
        PREFS_PENDING_KEY: string;
        showProperties: { value: boolean };
        atomsView: { value: string };
        atomsOrder: { value: { by: string; dir: string } };
        ensurePrefs: (passive?: boolean) => Promise<boolean>;
        setShowProperties: (next: boolean) => void;
        setAtomsView: (next: string) => Promise<boolean>;
        setAtomsOrder: (next: { by: string; dir: string }) => Promise<boolean>;
      };

      // 1. Fold + view change held in flight, then pagehide fires -> saved in sessionStorage under USER_A.
      state.me.value = { id: USER_A, name: "Ada", directory: "dir1" };
      holdPut = true;
      prefs.setShowProperties(false);
      void prefs.setAtomsView("list");
      void prefs.setAtomsOrder({ by: "changed", dir: "desc" });
      for (const fn of listeners.get("pagehide") ?? []) fn();
      holdPut = false;
      resolvePut?.(new Response("{}", { status: 200 }));

      const stored = JSON.parse(storage.getItem(prefs.PREFS_PENDING_KEY) ?? "null") as { who: string; at: number; patch: Record<string, unknown> };
      expect(stored.who).toBe(USER_A);
      expect(typeof stored.at).toBe("number");
      expect(Date.now() - stored.at).toBeLessThan(10_000);
      expect(stored.patch).toEqual({ show_properties: false, atoms_view: "list", atoms_order: { by: "changed", dir: "desc" } });

      // 2. Simulate a real cold reload (fresh prefs module instance, stale GET still returns defaults):
      //    pending wins for all three keys and remains stored.
      const prefsReload = (await import(`${prefsPath}?reload=1`)) as typeof prefs;
      state.me.value = { id: USER_A, name: "Ada", directory: "dir1" };
      await prefsReload.ensurePrefs(true);
      expect(prefsReload.showProperties.value).toBe(false);
      expect(prefsReload.atomsView.value).toBe("list");
      expect(prefsReload.atomsOrder.value).toEqual({ by: "changed", dir: "desc" });
      expect(storage.getItem(prefsReload.PREFS_PENDING_KEY)).not.toBeNull();

      // 3. Partial confirmation clears only confirmed keys.
      getBody = {
        show_system_atoms: false,
        show_properties: false,
        atoms_view: "explorer",
        atoms_order: { by: "changed", dir: "desc" },
      };
      await prefsReload.ensurePrefs(true);
      const partial = JSON.parse(storage.getItem(prefsReload.PREFS_PENDING_KEY) ?? "null") as { who: string; at: number; patch: Record<string, unknown> };
      expect(partial).toEqual({
        who: USER_A,
        at: stored.at,
        patch: { atoms_view: "list" },
      });

      // 4. Full confirmation clears sessionStorage entirely.
      getBody = { ...getBody, atoms_view: "list" };
      await prefsReload.ensurePrefs(true);
      expect(storage.getItem(prefsReload.PREFS_PENDING_KEY)).toBeNull();

      // 5. Other user ignores and clears USER_A's pending entry.
      storage.setItem(prefsReload.PREFS_PENDING_KEY, JSON.stringify({ who: USER_A, at: Date.now(), patch: { show_properties: false } }));
      state.me.value = { id: USER_B, name: "Bea", directory: "dir2" };
      getBody = { show_system_atoms: false, show_properties: true, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } };
      await prefsReload.ensurePrefs(true);
      expect(prefsReload.showProperties.value).toBe(true);
      expect(storage.getItem(prefsReload.PREFS_PENDING_KEY)).toBeNull();

      // 6. Malformed / missing-at / prototype-polluted entries are rejected and cleared.
      storage.setItem(prefsReload.PREFS_PENDING_KEY, `{"who":"${USER_B}","at":${Date.now()},"patch":{"__proto__":{"polluted":true},"extra":"x"}}`);
      await prefsReload.ensurePrefs(true);
      expect(storage.getItem(prefsReload.PREFS_PENDING_KEY)).toBeNull();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      storage.setItem(prefsReload.PREFS_PENDING_KEY, JSON.stringify({ who: USER_B, patch: { show_properties: false } }));
      await prefsReload.ensurePrefs(true);
      expect(prefsReload.showProperties.value).toBe(true);
      expect(storage.getItem(prefsReload.PREFS_PENDING_KEY)).toBeNull();

      // 7. Older than 10 s or backward clock: server value wins and entry is removed.
      storage.setItem(prefsReload.PREFS_PENDING_KEY, JSON.stringify({ who: USER_B, at: Date.now() - 10_001, patch: { show_properties: false } }));
      await prefsReload.ensurePrefs(true);
      expect(prefsReload.showProperties.value).toBe(true);
      expect(storage.getItem(prefsReload.PREFS_PENDING_KEY)).toBeNull();

      storage.setItem(prefsReload.PREFS_PENDING_KEY, JSON.stringify({ who: USER_B, at: Date.now() + 5_000, patch: { show_properties: false } }));
      await prefsReload.ensurePrefs(true);
      expect(prefsReload.showProperties.value).toBe(true);
      expect(storage.getItem(prefsReload.PREFS_PENDING_KEY)).toBeNull();

      // 8. Newer local change drops the superseded pending key while keeping remaining timestamp.
      const keepAt = Date.now();
      storage.setItem(prefsReload.PREFS_PENDING_KEY, JSON.stringify({ who: USER_B, at: keepAt, patch: { show_properties: false, atoms_view: "tiles" } }));
      prefsReload.showProperties.value = false;
      prefsReload.setShowProperties(true);
      expect(JSON.parse(storage.getItem(prefsReload.PREFS_PENDING_KEY) ?? "null")).toEqual({
        who: USER_B,
        at: keepAt,
        patch: { atoms_view: "tiles" },
      });
      void announce;
    } finally {
      restoreGlobals();
      if (origSession) Object.defineProperty(globalThis, "sessionStorage", origSession);
      else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
      (globalThis as { location?: unknown }).location = origLocation;
      (globalThis as { history?: unknown }).history = origHistory;
      globalThis.fetch = origFetch;
    }
  });
});

const chrome = chromeOf();
requireChromeInCi(chrome, "prefs reload Chrome test: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

async function frameEval<T>(p: Page, expr: string): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(
    `document.querySelector(".frame-host iframe[data-frame-state='shown']")?.src ?? null`,
  );
  if (!shownSrc) throw new Error("No visible app iframe");
  const { targetInfos } = (await p.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  };
  const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
  if (!iframeTarget) throw new Error("No sandboxed app iframe target");
  const { sessionId } = (await p.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as { sessionId: string };
  try {
    const res = (await p.send(
      "Runtime.evaluate",
      { expression: expr, returnByValue: true, awaitPromise: true },
      sessionId,
    )) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    return res.result!.value;
  } finally {
    await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

async function waitFrame(p: Page, readyExpr: string, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      if (await frameEval<boolean>(p, `Boolean(${readyExpr})`)) return;
      last = "it answered no";
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await nextFrames(p, 2);
  }
  let frameText = "";
  try {
    frameText = (await frameEval<string>(p, `document.body?.innerText?.slice(0, 200) ?? ""`)).replace(/\s+/g, " ");
  } catch {}
  throw new Error(`Frame did not satisfy ${readyExpr} for ${label} (${last}, text=${JSON.stringify(frameText)})`);
}

describe.skipIf(chrome === null)("prefs reload persistence (Chrome E2E with 300 ms held PUT)", () => {
  let atom: Started;
  let proxy: ReturnType<typeof Bun.serve>;
  let page: Page | null = null;
  let proxyOrigin = "";
  let noteId: Id = "";

  beforeAll(async () => {
    if (chrome === null) return;
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
    const upstream = `http://localhost:${atom.port}`;
    proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "PUT" && url.pathname === "/api/v1/me/prefs") {
          // timer-wait: confirm held prefs PUT does not lose the choice across an immediate reload
          await Bun.sleep(300);
        }
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom.port}`);
        const originHeader = headers.get("origin");
        if (originHeader !== null && originHeader.startsWith(proxyOrigin)) {
          headers.set("origin", upstream);
        }
        const hasBody = req.method !== "GET" && req.method !== "HEAD";
        const body = hasBody ? await req.arrayBuffer() : undefined;
        const upRes = await fetch(`${upstream}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          body,
          redirect: "manual",
        });
        const resHeaders = new Headers(upRes.headers);
        const csp = resHeaders.get("content-security-policy");
        if (csp !== null) {
          resHeaders.set("content-security-policy", csp.replaceAll(upstream, proxyOrigin));
        }
        const loc = resHeaders.get("location");
        if (loc !== null && loc.startsWith(upstream)) {
          resHeaders.set("location", `${proxyOrigin}${loc.slice(upstream.length)}`);
        }
        return new Response(upRes.body, { status: upRes.status, headers: resHeaders });
      },
    });
    proxyOrigin = `http://127.0.0.1:${proxy.port}`;

    const su = await fetch(`${proxyOrigin}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: proxyOrigin },
      body: JSON.stringify({ code: atom.gate.setup!.code, name: "Ada", password: "ada-prefs-reload-password-123" }),
    });
    expect(su.status).toBe(201);
    const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const suBody = (await su.json()) as { user: { id: Id }; guard: string };
    const adaDir = (await atom.kernel.reading(tx => directoryOf(tx, suBody.user.id)))!.id;
    const made = await fetch(`${proxyOrigin}/api/v1/atoms`, {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie, "X-Atom-Guard": suBody.guard },
      body: JSON.stringify({
        parent_id: adaDir,
        doc: { name: "Four.md", type: "atom.file.markdown", text: "---\na: 1\nb: 2\nc: 3\nd: 4\n---\n\nHello." },
      }),
    });
    expect(made.status).toBe(201);
    noteId = String(((await made.json()) as { id: Id }).id);

    page = await openChrome(chrome);
    await resize(page, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);
    await page.go(`${proxyOrigin}/`);
    expect(await page.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
    await showPasswordSignIn(page);
    await page.evaluate(`(() => {
      const set = (sel, val) => {
        const el = document.querySelector(sel);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      set('.sign-in input[name="name"]', "Ada");
      set('.sign-in input[name="password"]', "ada-prefs-reload-password-123");
    })()`);
    expect(await clickWhen(page, `document.querySelector('.sign-in button[type="submit"]')`)).toBe(true);
    expect(await page.until(`document.querySelector(".sign-in") === null`, 5000)).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    proxy?.stop(true);
    await atom?.stop();
  });

  test("folding Properties right before reload stays folded while PUT is held 300 ms, then clears sessionStorage", async () => {
    const p = page!;
    await p.go(`${proxyOrigin}/atoms/${noteId}`);
    await waitFrame(p, `document.querySelector('[data-role="properties-toggle"]')?.getAttribute("aria-expanded") === "true"`, "initial expanded frame");

    await frameEval(p, `document.querySelector('[data-role="properties-toggle"]').click()`);
    await p.reload();
    await waitFrame(p, `document.querySelector('[data-role="properties-toggle"]')?.textContent?.includes("Properties (4)")`, "immediate-reload folded frame");
    expect(await frameEval<string>(p, `document.querySelector('[data-role="properties-toggle"]').getAttribute("aria-expanded")`)).toBe("false");

    // Once the held PUT commits and the next GET confirms false, sessionStorage clears.
    expect(
      await p.evaluate<boolean>(`(async () => {
        for (let i = 0; i < 40; i++) {
          const r = await fetch("/api/v1/me/prefs");
          const d = await r.json();
          if (d.show_properties === false) return true;
          await new Promise(res => setTimeout(res, 25));
        }
        return false;
      })()`),
    ).toBe(true);
    await p.reload();
    await waitFrame(p, `document.querySelector('[data-role="properties-toggle"]')?.textContent?.includes("Properties (4)")`, "confirmed reload");
    expect(await p.until(`sessionStorage.getItem("atom.prefs.pending") === null`, 5000)).toBe(true);

    // Sign-out via the shell clears any pending prefs entry unconditionally.
    await p.evaluate(`sessionStorage.setItem("atom.prefs.pending", JSON.stringify({ who: "AdaUser12345", at: Date.now(), patch: { show_properties: false } }))`);
    await signOut(p);
    expect(await p.evaluate<string | null>(`sessionStorage.getItem("atom.prefs.pending")`)).toBeNull();
  }, 60_000);
});

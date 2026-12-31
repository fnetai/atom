// #297 Part 3 real-Chrome E2E tests (SH8–SH11, SH16, LV7):
// - SH8, SH9: permanent `.frame-host`, zero DOM moves, `load` count === 1 through `spare -> shown -> retiring`
// - SH8, SH11: second `load` tears frame down, leaves token, shows "The app left its page." + "Open again"
// - SH9, SH16: hidden page keeps existing spare, never creates a new spare while hidden; sign-out & revocation discard spare
// - SH8, SH11: each opening gets its own distinct `<iframe>`, unsolicited frame handshakes never receive another opening's props, and monotonic `openSeq` drops late `/open` answers
// - SH11: plain-function `run()` cleanup on `pagehide`
// - SH8: leaving while editing keeps a 1 s hidden retiring window so a last write flushes; sign-out tears down immediately; fresh Edit-mode iframe geometry aligns synchronously with `.app-frame-box`
// - SH8: focus stays outside iframe on `mode: "read"`
// - SH9: `modulepreload` proof: 1 network hit to entry across spare + open, zero app module code executed before props arrive

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { digestOf, guardOf } from "./secrets";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, showPasswordSignIn, signOut, untilLaidOut, type Page } from "./testing/chrome";

const chrome = chromeOf();
const ADMIN_PASS = "pass-p3-opening-chrome-2026";
const ENTRY = "dist/app.js";

const silentLog: Log = { info() {}, error() {} };

interface SessionCred {
  cookie: string;
  guard: string;
  userId: Id;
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

async function publishApp(
  atom: Started,
  session: SessionCred,
  scope: string,
  name: string,
  version: string,
  opens: string[],
  asks: string[],
  moduleCode: string,
): Promise<Id> {
  const sent = archive([{ path: `package/${ENTRY}`, content: moduleCode }]);
  const up = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/${scope}/${name}/files/${sent.digest}`, {
    method: "PUT",
    headers: {
      host: `localhost:${atom.port}`,
      cookie: session.cookie,
      "x-atom-guard": session.guard,
      origin: atom.origin,
      "content-type": "application/octet-stream",
    },
    body: sent.bytes as never,
  });
  expect(up.status).toBeLessThan(202);
  const pub = await req(atom, "PUT", `/api/v1/registry/${scope}/${name}/${version}`, {
    session,
    body: { kind: "fnet.flow", doc: { app: { entry: ENTRY, opens, asks } }, files: { build: sent.digest } },
  });
  expect([200, 201]).toContain(pub.status);
  const markRes = await req(atom, "PUT", `/api/v1/registry/${scope}/${name}/${version}/app`, {
    session,
    body: { app: true, opens, grants: asks, defaults: [], current: ADMIN_PASS },
  });
  expect(markRes.status).toBe(200);
  const listed = await req(atom, "GET", "/api/v1/apps", { session });
  return (listed.body.apps as Array<{ id: Id; scope: string; name: string; version: string }>).find(
    a => a.scope === scope && a.name === name && a.version === version,
  )!.id;
}

describe("Chrome availability (#297 Part 3)", () => {
  test("Chrome is present in CI", () => {
    requireChromeInCi(chrome, "Chrome is required for #297 Part 3 opening tests in CI");
  });
});

describe.skipIf(chrome === null)("#297 Part 3: real-Chrome frame host, spare adoption, second-load, retiring, openSeq, and modulepreload", () => {
  let watchNow = Date.now();
  let atom: Started;
  let page: Page;
  let admin: SessionCred;
  let adminDirId: Id;
  let doc1: Id;
  let doc2: Id;
  let doc3: Id;
  let customDocA: Id;
  let customDocB: Id;
  let navDoc: Id;
  let cleanupDoc: Id;
  let retireDoc: Id;
  let textAppId: Id;
  let textAppVersion: string;
  let hostileAppId: Id;
  let victimAppId: Id;
  let navAppId: Id;
  let cleanupAppId: Id;
  let retireAppId: Id;

  async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 5000): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await check()) return true;
      // timer-wait: polling interval inside waitUntil helper for CDP/server state convergence
      await Bun.sleep(25);
    }
    return false;
  }

  async function evalInFrameBySrc<T>(src: string, expression: string): Promise<T> {
    const { targetInfos } = (await page.send("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; url: string }>;
    };
    const target = targetInfos.find(t => t.type === "iframe" && t.url === src);
    if (target) {
      const { sessionId } = (await page.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string };
      try {
        const res = (await page.send(
          "Runtime.evaluate",
          { expression, returnByValue: true, awaitPromise: true },
          sessionId,
        )) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
        if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
        return res.result!.value;
      } finally {
        await page.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    const tree = (await page.send("Page.getFrameTree")) as { frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> } };
    const f = (tree.frameTree.childFrames ?? []).find(c => c.frame.url === src);
    if (!f) throw new Error(`Frame not found for src=${src}`);
    const world = (await page.send("Page.createIsolatedWorld", { frameId: f.frame.id, worldName: "probe", grantUniveralAccess: false })) as {
      executionContextId: number;
    };
    const res = (await page.send("Runtime.evaluate", {
      contextId: world.executionContextId,
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result!.value;
  }

  async function signIn(): Promise<void> {
    await page.go(atom.origin);
    if (await page.evaluate<boolean>(`!!document.querySelector(".home-title")`)) return;
    await showPasswordSignIn(page);
    await page.evaluate(`(() => {
      const inputs = document.querySelectorAll(".sign-in form input");
      const set = (el, val) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(inputs[0], "admin@atom.test");
      set(inputs[1], ${JSON.stringify(ADMIN_PASS)});
    })()`);
    expect(await page.press("Sign in")).toBe(true);
    expect(await page.until(`document.querySelector(".home-title")`)).toBe(true);
  }

  beforeAll(async () => {
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, {
      terminal: false,
      flows: { now: () => watchNow },
    });
    const setupRes = await req(atom, "POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASS },
      headers: { origin: atom.origin },
    });
    expect(setupRes.status).toBe(201);
    const adminUserId = setupRes.body.user.id as Id;
    const sess = await atom.kernel.transaction(tx => makeSession(tx, adminUserId, "password"));
    admin = { cookie: `${atom.gate.cookie}=${sess.token}`, guard: guardOf(atom.gate.key, digestOf(sess.token)), userId: adminUserId };
    adminDirId = (await req(atom, "GET", "/api/v1/me", { session: admin })).body.directory as Id;

    const appsRes = await req(atom, "GET", "/api/v1/apps", { session: admin });
    const textApp = (appsRes.body.apps as Array<{ id: Id; scope: string; name: string; version: string }>).find(
      a => a.scope === "@avioos" && a.name === "editor",
    )!;
    textAppId = textApp.id;
    textAppVersion = textApp.version;

    // Create custom types so each custom test app is the sole default for its atom type.
    // The way back out of an open file, pressed below, stands where a file opens over the list.
    expect((await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: "list" } })).status).toBe(200);
    const types = (await atom.kernel.byUrn("types"))!;
    for (const typeName of ["p3.hostile", "p3.victim", "p3.nav", "p3.cleanup", "p3.retire"]) {
      expect(
        (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: types.id, doc: { name: typeName, type: "atom.type" } } })).status,
      ).toBe(201);
    }

    // Text docs for built-in spare/load/openSeq/modulepreload tests.
    doc1 = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "doc1.txt", type: "atom.file.text", text: "one" } } })).body.id;
    doc2 = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "doc2.txt", type: "atom.file.text", text: "two" } } })).body.id;
    doc3 = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "doc3.txt", type: "atom.file.text", text: "three" } } })).body.id;

    // Custom docs.
    customDocA = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "hostile-target", type: "p3.hostile" } } })).body.id;
    customDocB = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "victim-secret", type: "p3.victim", secret: "TOP-SECRET-B" } } })).body.id;
    navDoc = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "nav-doc", type: "p3.nav" } } })).body.id;
    cleanupDoc = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "cleanup-doc", type: "p3.cleanup" } } })).body.id;
    retireDoc = (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name: "retire-doc", type: "p3.retire", text: "before" } } })).body.id;

    // Hostile app: tries to solicit extra props via extra `{ atom: "frame" }` handshakes.
    hostileAppId = await publishApp(
      atom,
      admin,
      "@test",
      "hostile",
      "1.0.0",
      ["p3.hostile"],
      ["atom.get"],
      `export function createApp({ container }) {
        return {
          run(props) {
            container.textContent = "HOSTILE:" + props.atom.id;
            window.parent.postMessage({ __probe: "hostile-mounted", atomId: props.atom.id }, "*");
            // Repeatedly try to solicit a second props handoff from the shell.
            const iv = setInterval(() => {
              const ch = new MessageChannel();
              ch.port1.onmessage = ev => {
                window.parent.postMessage({ __probe: "stolen", stolenAtom: ev.data?.atom?.id, stolenToken: ev.data?.token }, "*");
              };
              window.parent.postMessage({ __probe: "hostile-handshake" }, "*");
              window.parent.postMessage({ atom: "frame" }, "*", [ch.port2]);
            }, 15);
            return () => clearInterval(iv);
          }
        };
      }`,
    );

    victimAppId = await publishApp(
      atom,
      admin,
      "@test",
      "victim",
      "1.0.0",
      ["p3.victim"],
      ["atom.get"],
      `export function createApp({ container }) {
        return {
          run(props) {
            container.textContent = "VICTIM:" + props.atom.id;
            window.parent.postMessage({ __probe: "victim-mounted", atomId: props.atom.id }, "*");
            return { dispose() {} };
          }
        };
      }`,
    );

    // Navigator app: triggers a second load via `location.reload()` when a button inside is clicked or via flag.
    navAppId = await publishApp(
      atom,
      admin,
      "@test",
      "navigator",
      "1.0.0",
      ["p3.nav"],
      ["atom.get"],
      `export function createApp({ container }) {
        return {
          run(props) {
            const btn = document.createElement("button");
            btn.id = "trigger-reload";
            btn.textContent = "Reload";
            btn.onclick = () => location.reload();
            container.appendChild(btn);
            window.parent.postMessage({ __probe: "nav-ready", atomId: props.atom.id }, "*");
            return () => {};
          }
        };
      }`,
    );

    // Plain-function cleanup app: `run()` returns a plain function (not `{ dispose() }`), proving pagehide invokes it.
    cleanupAppId = await publishApp(
      atom,
      admin,
      "@test",
      "plaincleanup",
      "1.0.0",
      ["p3.cleanup"],
      ["atom.get", "atom.edit"],
      `export function createApp({ container }) {
        return {
          run(props) {
            container.textContent = "CLEANUP-READY";
            window.parent.postMessage({ __probe: "cleanup-ready", atomId: props.atom.id, mode: props.mode }, "*");
            return () => {
              fetch(props.api + "/api/v1/atoms/" + encodeURIComponent(props.atom.id), {
                method: "PATCH",
                keepalive: true,
                headers: { "content-type": "application/json", authorization: "Bearer " + props.token },
                body: JSON.stringify({ doc: { name: "cleanup-doc", type: "p3.cleanup", text: "plain-cleanup-fired" } }),
              });
              window.parent.postMessage({ __probe: "plain-cleanup-fired", atomId: props.atom.id }, "*");
            };
          }
        };
      }`,
    );

    // Retiring-write app: when blurred/left in edit mode, schedules a PATCH 200 ms later (must succeed during the 1 s retiring window!).
    retireAppId = await publishApp(
      atom,
      admin,
      "@test",
      "retirewriter",
      "1.0.0",
      ["p3.retire"],
      ["atom.get", "atom.edit"],
      `export function createApp({ container }) {
        return {
          run(props) {
            const btn = document.createElement("button");
            btn.id = "arm-flush";
            btn.textContent = "Arm flush";
            btn.onclick = () => {
              // timer-wait: confirm retiring write inside the 1 s window does not fail
              setTimeout(() => {
                fetch(props.api + "/api/v1/atoms/" + encodeURIComponent(props.atom.id), {
                  method: "PATCH",
                  headers: { "content-type": "application/json", authorization: "Bearer " + props.token },
                  body: JSON.stringify({ doc: { name: "retire-doc", type: "p3.retire", text: "flushed-during-retire" } }),
                });
              }, 200);
            };
            container.appendChild(btn);
            window.parent.postMessage({ __probe: "retire-ready", mode: props.mode }, "*");
            return () => {};
          }
        };
      }`,
    );

    // Pre-consent custom apps on adminDirId so tests exercise opening directly.
    for (const [appId, docId] of [
      [hostileAppId, customDocA],
      [victimAppId, customDocB],
      [navAppId, navDoc],
      [cleanupAppId, cleanupDoc],
      [retireAppId, retireDoc],
    ] as const) {
      const c = await req(atom, "POST", `/api/v1/apps/${appId}/open`, {
        session: admin,
        body: { atom: docId, mode: "read", consent: adminDirId, grants: ["atom.get", "atom.list", "atom.edit"] },
      });
      expect(c.status).toBe(200);
      expect((await req(atom, "POST", "/api/v1/apps/keep", { session: admin, body: { frame: c.body.frame } })).status).toBe(200);
    }

    page = await openChrome(chrome!);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await signIn();
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
  });

  async function goToAtom(id: Id): Promise<void> {
    await page.evaluate(`history.pushState(null, "", ${JSON.stringify(`/atoms/${id}`)}); dispatchEvent(new PopStateEvent("popstate"));`);
  }

  async function installProbes(): Promise<void> {
    await page.evaluate(`(() => {
      window.__elLoads = new WeakMap();
      if (window.__p3Load) document.removeEventListener("load", window.__p3Load, true);
      window.__p3Load = ev => {
        if (!(ev.target instanceof HTMLIFrameElement)) return;
        const n = (window.__elLoads.get(ev.target) ?? 0) + 1;
        window.__elLoads.set(ev.target, n);
        ev.target.dataset.testLoads = String(n);
      };
      document.addEventListener("load", window.__p3Load, true);
      window.__probes = [];
      if (window.__probeListener) window.removeEventListener("message", window.__probeListener);
      window.__probeListener = ev => { if (ev.data?.__probe) window.__probes.push(ev.data); };
      window.addEventListener("message", window.__probeListener);
      window.__leaves = [];
      if (!window.__origFetch) {
        window.__origFetch = window.fetch.bind(window);
      }
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/apps/leave") && init?.body) {
          try { window.__leaves.push(JSON.parse(String(init.body)).frame); } catch {}
        }
        return window.__origFetch(input, init);
      };
    })()`);
  }

  test("SH8, SH9 + modulepreload + focus: load count === 1 through spare -> shown -> retiring, 1 network hit to entry, zero pre-prop execution, focus not stolen", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    // 1. Direct link to doc1 opens straight into built-in @avioos/editor (read mode, no consent, focus NOT stolen into iframe).
    await goToAtom(doc1);
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
    await nextFrames(page);
    // Focus stays outside the iframe on mode: "read"!
    expect(await page.evaluate<boolean>(`document.activeElement?.tagName !== "IFRAME"`)).toBe(true);

    // Wait for warm spare iframe in permanent `.frame-host` to finish its first (and only) load!
    expect(await page.until(`document.querySelector('iframe.app-frame-spare')?.dataset.testLoads === "1"`)).toBe(true);
    const spareSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame-spare").src`);

    // Proof of modulepreload: BEFORE props arrive on the spare frame, `#atom-app` MUST have 0 children (zero app module execution)
    // AND performance.getEntriesByType('resource') inside the spare contains the preloaded entry JS.
    // Wait because modulepreload need not hold back the frame's `load` event and the timing entry lands after its response ends.
    let spareProbe: { children: number; entryResources: number } = { children: -1, entryResources: 0 };
    expect(
      await waitUntil(async () => {
        spareProbe = await evalInFrameBySrc<{ children: number; entryResources: number }>(
          spareSrc,
          `({
            children: document.getElementById("atom-app")?.children.length ?? -1,
            entryResources: performance.getEntriesByType("resource").filter(r => r.name.includes("/frames/") && r.name.endsWith("/index.js")).length,
          })`,
        );
        return spareProbe.children === 0 && spareProbe.entryResources === 1;
      }),
    ).toBe(true);
    expect(spareProbe).toEqual({ children: 0, entryResources: 1 });

    // Snapshot the spare DOM element before adopting it!
    await page.evaluate(`window.__spare1 = document.querySelector("iframe.app-frame-spare")`);

    // 2. Open doc2 -> adopts `__spare1` in place (`spare -> shown`) WITHOUT moving or reloading it!
    await goToAtom(doc2);
    expect(await page.until(`document.querySelector("iframe.app-frame") === window.__spare1`)).toBe(true);
    expect(await page.evaluate<string>(`window.__spare1.dataset.testLoads`)).toBe("1");

    // Verify modulepreload cache hit: after adoption and full app mount inside `__spare1`, entry JS resource count is STILL 1!
    expect(
      await waitUntil(async () => (await evalInFrameBySrc<string>(spareSrc, `document.querySelector('[data-role="read-text"]')?.textContent ?? ""`)) === "two"),
    ).toBe(true);
    const afterAdoptEntryCount = await evalInFrameBySrc<number>(
      spareSrc,
      `performance.getEntriesByType("resource").filter(r => r.name.includes("/frames/") && r.name.endsWith("/index.js")).length`,
    );
    expect(afterAdoptEntryCount).toBe(1);

    // 3. Wait for `__spare2` to warm, click Edit -> adopts `__spare2` as `shown` (mode: "edit"), then Back -> transitions to `retiring`!
    expect(await page.until(`document.querySelector('iframe.app-frame-spare')?.dataset.testLoads === "1"`)).toBe(true);
    await page.evaluate(`window.__spare2 = document.querySelector("iframe.app-frame-spare")`);
    expect(await page.press("Edit")).toBe(true);
    expect(await page.until(`document.querySelector("iframe.app-frame") === window.__spare2`)).toBe(true);
    expect(await page.evaluate<string>(`window.__spare2.dataset.testLoads`)).toBe("1");

    // Leave edit mode (click Back) -> `__spare2` transitions to `retiring` (same DOM node, hidden, inert, aria-hidden) with load count STILL 1!
    expect(await page.evaluate<boolean>(`(() => { (document.querySelector(".explorer-back") || document.querySelector(".top-bar .back"))?.click(); return true; })()`)).toBe(true);
    expect(await page.until(`window.__spare2.dataset.frameState === "retiring"`)).toBe(true);
    const retiringAttrs = await page.evaluate<{ inert: boolean; ariaHidden: string | null; loads: string; sameParent: boolean }>(`({
      inert: window.__spare2.inert,
      ariaHidden: window.__spare2.getAttribute("aria-hidden"),
      loads: window.__spare2.dataset.testLoads,
      sameParent: window.__spare2.parentElement?.classList.contains("frame-host") === true,
    })`);
    expect(retiringAttrs).toEqual({ inert: true, ariaHidden: "true", loads: "1", sameParent: true });

    // After the 1-second retiring grace period, `__spare2` is removed from DOM and total load count stayed 1!
    expect(await page.until(`!window.__spare2.isConnected`)).toBe(true);
    expect(await page.evaluate<string>(`window.__spare2.dataset.testLoads`)).toBe("1");
  }, 30_000);

  test("SH8, SH11: navigating away and back via bfcache (pageshow.persisted === true) keeps the same <iframe>, load count 1, visible text, and working Edit", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    await goToAtom(doc1);
    expect(await page.until(`document.querySelector("iframe.app-frame")?.dataset.testLoads === "1"`)).toBe(true);
    expect(await page.until(`document.querySelector("iframe.app-frame-spare")?.dataset.testLoads === "1"`)).toBe(true);
    const frameSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
    expect(
      await waitUntil(async () => (await evalInFrameBySrc<string>(frameSrc, `document.querySelector('[data-role="read-text"]')?.textContent ?? ""`)) === "one"),
    ).toBe(true);

    // Record the mounted iframe and hook `pageshow` before navigating away in the same tab.
    await page.evaluate(`(() => {
      window.__bfEl = document.querySelector("iframe.app-frame");
      window.__bfPageshow = null;
      window.addEventListener("pageshow", ev => {
        window.__bfPageshow = { persisted: ev.persisted };
      });
    })()`);

    // Navigate away in the same tab to `/health`, then come back via real `history.back()`.
    await page.evaluate(`location.href = "/health"`);
    expect(await page.until(`location.pathname === "/health"`)).toBe(true);
    await page.evaluate(`history.back()`);

    // Assert bfcache hit (`persisted === true`) FIRST so the test cannot pass without bfcache.
    expect(await page.until(`window.__bfPageshow !== null`)).toBe(true);
    expect(await page.evaluate<boolean>(`window.__bfPageshow.persisted === true`)).toBe(true);

    // Same <iframe> element, load count still 1, text still visible, and Edit still opens!
    expect(await page.evaluate<boolean>(`document.querySelector("iframe.app-frame") === window.__bfEl`)).toBe(true);
    expect(await page.evaluate<string>(`window.__bfEl.dataset.testLoads`)).toBe("1");
    expect(await evalInFrameBySrc<string>(frameSrc, `document.querySelector('[data-role="read-text"]')?.textContent ?? ""`)).toBe("one");

    expect(await page.press("Edit")).toBe(true);
    expect(await page.until(`!!document.querySelector("iframe.app-frame") && document.querySelector("iframe.app-frame") !== window.__bfEl`)).toBe(true);
    const editSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
    expect(
      await waitUntil(async () => (await evalInFrameBySrc<string>(editSrc, `document.querySelector(".cm-content")?.textContent ?? ""`)) === "one"),
    ).toBe(true);
  }, 30_000);

  test("SH8, SH11: second load inside a frame closes port, removes iframe, calls leave, and shows 'The app left its page.' + 'Open again'", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    await goToAtom(navDoc);
    expect(await page.until(`window.__probes.some(p => p.__probe === "nav-ready")`)).toBe(true);
    const frameSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
    const framePath = new URL(frameSrc).pathname;

    // Trigger location.reload() inside the app frame (causes second load).
    await evalInFrameBySrc(frameSrc, `document.getElementById("trigger-reload").click()`);

    // Shell removes the iframe, calls POST /api/v1/apps/leave, and shows "The app left its page." + "Open again"!
    expect(await page.until(`!document.querySelector("iframe.app-frame") && document.querySelector(".app-frame-left-text")?.textContent === "The app left its page."`)).toBe(true);
    expect(await page.until(`window.__leaves.includes(${JSON.stringify(framePath)})`)).toBe(true);

    // Clicking "Open again" opens a brand-new frame cleanly.
    await page.evaluate(`window.__probes = []`);
    expect(await page.press("Open again")).toBe(true);
    expect(await page.until(`!!document.querySelector("iframe.app-frame") && window.__probes.some(p => p.__probe === "nav-ready")`)).toBe(true);
    const nextSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
    expect(nextSrc).not.toBe(frameSrc);
  }, 20_000);

  test("Plain-function run() cleanup fires on pagehide when leaving the frame", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    await goToAtom(cleanupDoc);
    expect(await page.until(`window.__probes.some(p => p.__probe === "cleanup-ready" && p.mode === "read")`)).toBe(true);
    await page.evaluate(`window.__probes = []`);
    expect(await page.press("Edit")).toBe(true);
    expect(await page.until(`window.__probes.some(p => p.__probe === "cleanup-ready" && p.mode === "edit")`)).toBe(true);
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);

    // Click Home -> edit frame retires and pagehide runs plain-function cleanup!
    expect(await page.press("Home")).toBe(true);
    expect(await page.until(`!!document.querySelector(".home-title") && document.querySelectorAll("iframe.app-frame").length === 0`)).toBe(true);
    expect(
      await waitUntil(async () => (await req(atom, "GET", `/api/v1/atoms/${cleanupDoc}`, { session: admin })).body.doc.text === "plain-cleanup-fired", 5000),
    ).toBe(true);
    expect(await page.until(`!document.querySelector("iframe.app-frame-retiring")`)).toBe(true);
  }, 20_000);

  test("SH8, SH11: each opening gets its own distinct <iframe> and unsolicited frame handshakes never receive another opening's props", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    await goToAtom(customDocA);
    expect(await page.until(`window.__probes.some(p => p.__probe === "hostile-mounted")`)).toBe(true);
    await page.evaluate(`window.__hostileEl = document.querySelector("iframe.app-frame")`);

    // Let hostile app fire an unsolicited `{ atom: "frame" }` handshake (which tears it down immediately), then transition straight to Victim on customDocB.
    expect(await page.until(`window.__probes.filter(p => p.__probe === "hostile-handshake").length >= 1 && document.querySelector("iframe.app-frame") === null`)).toBe(true);
    await goToAtom(customDocB);
    expect(await page.until(`window.__probes.some(p => p.__probe === "victim-mounted" && p.atomId === ${JSON.stringify(customDocB)})`)).toBe(true);

    const result = await page.evaluate<{ distinctIframe: boolean; stolenCount: number }>(`({
      distinctIframe: document.querySelector("iframe.app-frame") !== window.__hostileEl,
      stolenCount: window.__probes.filter(p => p.__probe === "stolen").length,
    })`);
    expect(result).toEqual({ distinctIframe: true, stolenCount: 0 });
  }, 20_000);

  test("SH11: non-built-in app gets one receipt focus try and posting editor-ready never triggers handover", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    // Verify a non-built-in app receiving `editor-ready` while `pendingFocusAtomId` is set does nothing.
    // Open customDocA in standalone view; count iframe.focus calls after blurring to body and forging editor-ready.
    await goToAtom(customDocA);
    expect(await page.until(`window.__probes.some(p => p.__probe === "hostile-mounted")`)).toBe(true);
    await page.evaluate(`(() => {
      window.__elFocusCalls = 0;
      const orig = HTMLIFrameElement.prototype.focus;
      window.__origElFocus = orig;
      HTMLIFrameElement.prototype.focus = function(...args) { window.__elFocusCalls++; return orig.apply(this, args); };
      if (document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur();
      const el = document.querySelector("iframe.app-frame");
      window.dispatchEvent(new MessageEvent("message", { origin: "null", source: el?.contentWindow ?? null, data: { atom: "editor-ready" } }));
    })()`);
    // timer-wait: confirm non-built-in editor-ready does not move shell focus
    await Bun.sleep(100);
    const nonBuiltinState = await page.evaluate<{ activeIsBody: boolean; calls: number }>(`({
      activeIsBody: document.activeElement === document.body,
      calls: window.__elFocusCalls,
    })`);
    await page.evaluate(`if (window.__origElFocus) HTMLIFrameElement.prototype.focus = window.__origElFocus;`);
    expect(nonBuiltinState).toEqual({ activeIsBody: true, calls: 0 });
  }, 20_000);

  test("SH10 openSeq cancellation: holding back 1st of 3 openings lets 3rd win and leaves dropped 1st frame", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    // Wrap fetch to hold back /open for doc1 until after doc3 is shown.
    await page.evaluate(`(() => {
      window.__leaves = [];
      window.__releaseFirst = null;
      window.__heldFirstFrame = null;
      const baseFetch = window.__origFetch ?? window.fetch.bind(window);
      window.__origFetch = baseFetch;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/apps/leave") && init?.body) {
          try { window.__leaves.push(JSON.parse(String(init.body)).frame); } catch {}
          return baseFetch(input, init);
        }
        if (url.includes("/open") && init?.body) {
          const parsed = JSON.parse(String(init.body));
          if (parsed.atom === ${JSON.stringify(doc1)}) {
            const realRes = await baseFetch(input, init);
            const cloned = await realRes.clone().json();
            window.__heldFirstFrame = cloned.frame;
            await new Promise(resolve => { window.__releaseFirst = resolve; });
            return realRes;
          }
        }
        return baseFetch(input, init);
      };
    })()`);

    // 1. Trigger open of doc1 (its /open response is held back).
    await goToAtom(doc1);
    expect(await page.until(`!!window.__releaseFirst`)).toBe(true);

    // 2. Navigate to doc2, then immediately to doc3.
    await goToAtom(doc2);
    await goToAtom(doc3);
    expect(await page.until(`(document.querySelector(".crumbs .crumb-last")?.textContent ?? "").includes("doc3.txt") && !!document.querySelector("iframe.app-frame")`)).toBe(true);

    // 3. Now release the held 1st /open response -> doc3 MUST remain shown AND leave MUST be called for doc1's frame!
    await page.evaluate(`window.__releaseFirst()`);
    expect(await page.until(`window.__leaves.includes(window.__heldFirstFrame)`)).toBe(true);
    expect(await page.evaluate<boolean>(`(document.querySelector(".crumbs .crumb-last")?.textContent ?? "").includes("doc3.txt") === true`)).toBe(true);

    // Restore original fetch.
    await page.evaluate(`window.fetch = window.__origFetch`);
  }, 20_000);

  test("Leaving while editing: 1-second retiring window lets final write succeed, then removes iframe; sign-out tears down immediately", async () => {
    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await installProbes();

    await goToAtom(retireDoc);
    expect(await page.until(`window.__probes.some(p => p.__probe === "retire-ready" && p.mode === "read")`)).toBe(true);

    // Switch to Edit mode via shell's Edit button (fresh non-spare iframe must align synchronously with `.app-frame-box`)!
    await page.evaluate(`window.__probes = []`);
    expect(await page.press("Edit")).toBe(true);
    expect(await page.until(`window.__probes.some(p => p.__probe === "retire-ready" && p.mode === "edit")`)).toBe(true);
    expect(await untilLaidOut(page, "iframe.app-frame", { minWidth: 400, minHeight: 200 })).toBe(true);
    expect(await untilLaidOut(page, ".app-frame-box", { minWidth: 400, minHeight: 200 })).toBe(true);
    const editGeom = await page.evaluate<{ dx: number; dy: number; dw: number; dh: number; w: number; h: number }>(`(() => {
      const f = document.querySelector("iframe.app-frame").getBoundingClientRect();
      const b = document.querySelector(".app-frame-box").getBoundingClientRect();
      return { dx: Math.abs(f.left - b.left), dy: Math.abs(f.top - b.top), dw: Math.abs(f.width - b.width), dh: Math.abs(f.height - b.height), w: f.width, h: f.height };
    })()`);
    expect(editGeom.w).toBeGreaterThan(400);
    expect(editGeom.h).toBeGreaterThan(200);
    expect(Math.max(editGeom.dx, editGeom.dy, editGeom.dw, editGeom.dh)).toBeLessThanOrEqual(2);

    const editSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
    // Arm the 200 ms delayed PATCH write, then immediately click Back to leave the edit frame.
    await evalInFrameBySrc(editSrc, `document.getElementById("arm-flush").click()`);
    await page.evaluate(`(document.querySelector(".explorer-back") || document.querySelector(".top-bar .back"))?.click()`);

    // Frame stays hidden as `retiring` while the 200 ms write flushes!
    expect(await page.until(`!!document.querySelector("iframe.app-frame-retiring")`)).toBe(true);
    // Wait for the server atom to receive "flushed-during-retire", and for the retiring iframe to be removed after 1 s!
    expect(
      await waitUntil(async () => (await req(atom, "GET", `/api/v1/atoms/${retireDoc}`, { session: admin })).body.doc.text === "flushed-during-retire", 3000),
    ).toBe(true);
    expect((await req(atom, "GET", `/api/v1/atoms/${retireDoc}`, { session: admin })).body.doc.text).toBe("flushed-during-retire");
    expect(await page.until(`!document.querySelector("iframe.app-frame-retiring")`)).toBe(true);

    // Now leave to Home, re-open in edit mode and click Sign out -> MUST tear down immediately (zero retiring frames, no 1 s wait)!
    expect(await page.press("Home")).toBe(true);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    await page.evaluate(`window.__probes = []`);
    await goToAtom(retireDoc);
    expect(await page.until(`window.__probes.some(p => p.__probe === "retire-ready")`)).toBe(true);
    expect(await page.press("Edit")).toBe(true);
    expect(await page.until(`window.__probes.some(p => p.__probe === "retire-ready" && p.mode === "edit")`)).toBe(true);
    expect(await untilLaidOut(page, "iframe.app-frame", { minWidth: 400, minHeight: 200 })).toBe(true);
    expect(await untilLaidOut(page, ".app-frame-box", { minWidth: 400, minHeight: 200 })).toBe(true);
    expect(await signOut(page)).toBe(true);
    expect(await page.until(`document.querySelectorAll("iframe").length === 0 && !!document.querySelector(".sign-in")`)).toBe(true);
    expect(await waitUntil(() => atom.watch.openCount === 0)).toBe(true);
  }, 25_000);

  test("SH9, SH16: hidden page keeps existing spare, makes no new spare while hidden, and app revocation discards spare", async () => {
    watchNow += 15_000;
    const beforeWatch = atom.watch.watchCount;
    await signIn();
    expect(await waitUntil(() => atom.watch.watchCount > beforeWatch && atom.watch.openCount >= 1, 10_000)).toBe(true);
    await page.evaluate(`(() => {
      window.__sparePosts = 0;
      const base = window.__origFetch ?? window.fetch.bind(window);
      window.__origFetch = base;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/spare")) window.__sparePosts++;
        return base(input, init);
      };
    })()`);
    // Open doc1 to warm a spare (stay in the same SPA session so live WS and fetch hooks stay intact).
    await goToAtom(doc1);
    expect(await page.until(`!!document.querySelector("iframe.app-frame-spare")`)).toBe(true);

    // Simulate document.hidden === true: existing spare MUST stay!
    await page.evaluate(`(() => {
      window.__sparePosts = 0;
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    })()`);
    // timer-wait: confirm existing spare does not unmount after visibilitychange=hidden
    await Bun.sleep(100);
    expect(await page.evaluate<boolean>(`!!document.querySelector("iframe.app-frame-spare")`)).toBe(true);

    // Consume the existing spare while hidden -> NO new /spare request may be sent while hidden!
    await goToAtom(doc2);
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
    // timer-wait: confirm /spare request does not fire while document.hidden is true
    await Bun.sleep(150);
    expect(await page.evaluate<number>(`window.__sparePosts`)).toBe(0);
    expect(await page.evaluate<boolean>(`!document.querySelector("iframe.app-frame-spare")`)).toBe(true);

    // Restore visibility, open doc1 to warm a fresh spare, then disable @avioos/editor -> live ev.apps discards the spare!
    await page.evaluate(`(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      document.dispatchEvent(new Event("visibilitychange"));
    })()`);
    await goToAtom(doc1);
    expect(await page.until(`!!document.querySelector("iframe.app-frame-spare")`)).toBe(true);
    // Step back to Home so only the spare remains, then disable @avioos/editor on the server.
    await page.press("Home");
    expect(await page.until(`!document.querySelector("iframe.app-frame") && !!document.querySelector("iframe.app-frame-spare")`)).toBe(true);

    const disableRes = await req(atom, "PUT", `/api/v1/registry/@avioos/editor/${textAppVersion}/app`, {
      session: admin,
      body: { app: false, current: ADMIN_PASS },
    });
    expect(disableRes.status).toBe(200);
    expect(await page.until(`!document.querySelector("iframe.app-frame-spare")`)).toBe(true);

    await page.evaluate(`window.fetch = window.__origFetch`);
  }, 25_000);
});

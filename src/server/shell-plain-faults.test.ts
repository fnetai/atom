// #309: Chrome end-to-end tests covering plain user-facing shell fixes:
// - Agent keys rendered with shared `.ld-card` styling (no unstyled browser bullets).
// - Consent sheet focuses "Don’t allow", stays open & busy while opening, and shows failure Banner on error.
// - Retryable errors (5xx/network) show failure Banner + "Try again" while 403/404 stay calm Empty (Sites & Atoms).
// - Mid-load live folder notices coalesce into one follow-up refresh and are skipped after leaving the folder.
// - Tiles Draft mark sits top-left with zero overlap against the top-right `…` button.
// - List view `.row-dots-btn` carries `aria-hidden="true"` matching Explorer/Columns/Tiles.
// - VersionRuns vault error & Home held-call failure settled row use `role="alert"`.
// - Sites "Load more" uses `Button busy` (keeps label, sets `aria-busy`).
// - Explorer tree inline loading honors the 100 ms delay before showing "Loading…".
// - ⌘K opened from Home before Atoms loads sizes the Bin icon to match its neighbour rows.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { archive } from "./registry/files/testing";
import { chromeOf, openChrome, requireChromeInCi, showPasswordSignIn, untilLaidOut, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "shell plain faults: CI has no Chrome");

const ADA = { name: "Ada", password: "ada-plain-faults-password-123" };
const ENTRY = "dist/index.js";
const OUTSIDE_APP_JS = `export function createApp({ container }) {
  return { run() { container.textContent = "CUSTOM-OK"; return () => {}; } };
}`;

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch {}
    // timer-wait: polling interval for Chrome/server state convergence
    await Bun.sleep(40);
  }
  return false;
}

describe.skipIf(chrome === null)("shell plain faults in Chrome (#309)", () => {
  let atom: Started;
  let page: Page;
  let origin: string;
  let adaId: Id;
  let adaDir: Id;
  let adaCookie: string;
  let adaGuard: string;
  let agentId: string;
  let draftMdId: Id;
  let customDocId: Id;
  let gwRootId: Id;
  let hostId: Id;
  let liveFolderId: Id;
  let delayFolderId: Id;
  let regVerId: Id;

  const req = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const res = await fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(headers ?? { origin, cookie: adaCookie, "x-atom-guard": adaGuard }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  };

  async function signIn(): Promise<void> {
    await page.go(`${origin}/`);
    await showPasswordSignIn(page);
    await page.evaluate(`(() => {
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const [u, p] = document.querySelectorAll("input");
      set(u, ${JSON.stringify(ADA.name)});
      set(p, ${JSON.stringify(ADA.password)});
      document.querySelector('button[type="submit"]').click();
    })()`);
    expect(await page.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);
    await untilLaidOut(page, "h1.home-title");
  }

  async function clearPageFetchPatch(): Promise<void> {
    await page.evaluate(`(() => {
      if (window.__origFetch) {
        window.fetch = window.__origFetch;
        delete window.__origFetch;
      }
      delete window.__pfLog;
    })()`);
  }

  async function installStatusMock(pattern: string, status: number, error: string): Promise<string> {
    const res = (await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.__origFetch = orig;
        window.__mockStatus = { pattern: ${JSON.stringify(pattern)}, status: ${status}, error: ${JSON.stringify(error)} };
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const m = window.__mockStatus;
          if (m && url.includes(m.pattern)) {
            return new Response(JSON.stringify({ error: m.error }), { status: m.status, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`,
    })) as { identifier: string };
    return res.identifier;
  }

  beforeAll(async () => {
    let setupCode = "";
    atom = await start(
      readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0" }),
      {
        info: msg => {
          if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim();
        },
        error: () => {},
      },
      { terminal: true },
    );
    origin = atom.origin;

    const su = await fetch(`${origin}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ code: setupCode, name: ADA.name, password: ADA.password }),
    });
    expect(su.status).toBe(201);
    adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const suBody = (await su.json()) as { user: { id: Id }; guard: string };
    adaId = suBody.user.id;
    adaGuard = suBody.guard;
    adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

    // Seed agent + active key for You › Agents › Agent detail card test.
    const ag = await req("POST", "/api/v1/me/agents", {
      name: "CardBot",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      current: ADA.password,
    });
    expect(ag.status).toBe(201);
    agentId = String(ag.data!.id);
    const keyRes = await req("POST", `/api/v1/me/agents/${agentId}/keys`, {
      name: "Laptop Key",
      current: ADA.password,
    });
    expect(keyRes.status).toBe(201);

    // Seed a held call (move triggers 202 held call for agents) so Home › Waiting for you shows an inline row.
    const heldFolderId = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "HeldZone", type: "atom.folder" } })).data!.id) as Id;
    const heldDest = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "HeldDest", type: "atom.folder" } })).data!.id) as Id;
    const heldTarget = ((await req("POST", "/api/v1/atoms", { parent_id: heldFolderId, doc: { name: "Item.md", type: "atom.file.markdown", text: "v1\n" } })).data!.id) as Id;
    const agToken = String(keyRes.data!.token);
    const askMove = await fetch(`${origin}/api/v1/atoms/${heldTarget}/move`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, authorization: `Bearer ${agToken}` },
      body: JSON.stringify({ parent_id: heldDest }),
    });
    expect(askMove.status).toBe(202);

    // Seed drafted Markdown file for Tiles Draft vs `…` overlap and List `aria-hidden`.
    draftMdId = ((await req("POST", "/api/v1/atoms", {
      parent_id: adaDir,
      doc: { name: "DraftTile.md", type: "atom.file.markdown", text: "# Draft\n" },
    })).data!.id) as Id;
    const draftAtom = (await atom.kernel.reading(tx => tx.get(draftMdId)))!;
    const putDraft = await req("PUT", `/api/v1/atoms/${draftMdId}/draft`, {
      text: "# Draft updated\n",
      revision: draftAtom.revision,
      app: "@avioos/editor",
    });
    expect(putDraft.status).toBe(200);

    // Seed a second file for multi-select bar test on coarse pointer.
    await req("POST", "/api/v1/atoms", {
      parent_id: adaDir,
      doc: { name: "Second.md", type: "atom.file.markdown", text: "# Second\n" },
    });

    // Seed folders for mid-load live refresh and 100 ms tree loading delay.
    liveFolderId = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "LiveLoad", type: "atom.folder" } })).data!.id) as Id;
    await req("POST", "/api/v1/atoms", { parent_id: liveFolderId, doc: { name: "Existing.md", type: "atom.file.markdown", text: "ok\n" } });
    delayFolderId = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "SlowSub", type: "atom.folder" } })).data!.id) as Id;
    await req("POST", "/api/v1/atoms", { parent_id: delayFolderId, doc: { name: "Leaf.md", type: "atom.file.markdown", text: "leaf\n" } });

    // Seed an outside app requiring consent + a custom atom opened by it.
    const sent = archive([{ path: `package/${ENTRY}`, content: OUTSIDE_APP_JS }]);
    expect((await fetch(`${origin}/api/v1/registry/@plain/viewer/files/${sent.digest}`, {
      method: "PUT",
      headers: { origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: sent.bytes,
    })).status).toBeLessThan(202);
    const verRes = await req("PUT", "/api/v1/registry/@plain/viewer/1.0.0", {
      kind: "fnet.flow",
      doc: {
        app: { entry: ENTRY, opens: ["atom"], asks: ["atom.get", "atom.edit"] },
      },
      files: { build: sent.digest },
    });
    expect(verRes.status).toBe(201);
    const appMark = await req("PUT", "/api/v1/registry/@plain/viewer/1.0.0/app", {
      app: true,
      opens: ["atom"],
      grants: ["atom.get", "atom.edit"],
      current: ADA.password,
    });
    expect(appMark.status).toBe(200);
    customDocId = ((await req("POST", "/api/v1/atoms", {
      parent_id: adaDir,
      doc: { name: "ConsentDoc", type: "atom", text: "hi" },
    })).data!.id) as Id;

    // Seed a registry flow version declaring a secret so VersionRunsSheet loads `/api/v1/vault`.
    const flowArc = archive([{ path: "package/dist/flow.js", content: "export default () => ({});\n" }]);
    expect((await fetch(`${origin}/api/v1/registry/@plain/runner/files/${flowArc.digest}`, {
      method: "PUT",
      headers: { origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: flowArc.bytes,
    })).status).toBeLessThan(202);
    const flowVerRes = await req("PUT", "/api/v1/registry/@plain/runner/1.0.0", {
      kind: "fnet.flow",
      doc: {
        secrets: ["api_key"],
        entries: { host: { file: "dist/flow.js", flows: ["main"] } },
      },
      files: { build: flowArc.digest },
    });
    expect(flowVerRes.status).toBe(201);
    regVerId = String((flowVerRes.data!.version as { id: Id }).id);

    // Seed one gateway host for Sites error and pagination tests.
    const gwRoot = await atom.kernel.byUrn("gateway");
    expect(gwRoot).not.toBeNull();
    gwRootId = gwRoot!.id;
    hostId = (await atom.kernel.create({
      parent_id: gwRootId,
      doc: { name: "docs.example", type: "gateway.host" },
    })).id;

    page = await openChrome(chrome!);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await signIn();
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
  });

  test("agent keys list uses shared card styling without browser bullets", async () => {
    await page.go(`${origin}/you/agents/${agentId}`);
    expect(await page.until(`document.querySelector('[aria-labelledby="agent-keys"]') !== null`)).toBe(true);
    const st = await page.evaluate<{
      isCardList: boolean;
      hasCard: boolean;
      listStyleType: string;
      borderTopWidth: string;
    }>(`(() => {
      const ul = document.querySelector('ul[aria-labelledby="agent-keys"]');
      const li = ul?.querySelector("li");
      return {
        isCardList: ul?.classList.contains("ld-card-list") === true,
        hasCard: li?.classList.contains("ld-card") === true,
        listStyleType: ul ? getComputedStyle(ul).listStyleType : "",
        borderTopWidth: li ? getComputedStyle(li).borderTopWidth : "0px",
      };
    })()`);
    expect(st.isCardList).toBe(true);
    expect(st.hasCard).toBe(true);
    expect(st.listStyleType).toBe("none");
    expect(st.borderTopWidth).not.toBe("0px");
  }, 30_000);

  test("consent sheet focuses Don’t allow, stays open and busy while opening, shows failure banner, and closes on success", async () => {
    await page.go(`${origin}/atoms/${customDocId}`);
    expect(await page.until(`document.querySelector(".explorer-unconsented button") !== null`)).toBe(true);
    await untilLaidOut(page, ".explorer-unconsented button");
    await page.evaluate(`document.querySelector(".explorer-unconsented button").click()`);
    expect(await page.until(`document.querySelector("dialog[open] .consent-actions") !== null`)).toBe(true);

    const initialFocus = await page.evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`);
    expect(initialFocus).toBe("Don’t allow");

    // Hold /open request, then fail it with 503.
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__consentGate = null;
      window.__failConsent = true;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (window.__failConsent && url.includes("/api/v1/apps/") && url.endsWith("/open")) {
          await new Promise(resolve => { window.__consentGate = resolve; });
          return new Response(JSON.stringify({ error: "store.busy" }), { status: 503, headers: { "content-type": "application/json" } });
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`window.__consentGate !== null`))).toBe(true);

    const whileBusy = await page.evaluate<{ dialogOpen: boolean; allowBusy: string | null }>(`(() => {
      const dlg = document.querySelector("dialog[open]");
      const allow = [...(dlg?.querySelectorAll("button") ?? [])].find(b => b.textContent.trim() === "Allow");
      return { dialogOpen: dlg !== null, allowBusy: allow?.getAttribute("aria-busy") ?? null };
    })()`);
    expect(whileBusy).toEqual({ dialogOpen: true, allowBusy: "true" });

    // Release 503 -> sheet stays open with failure Banner (role="alert").
    await page.evaluate(`window.__consentGate?.()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector("dialog[open] .banner.failure[role='alert']") !== null`),
      ),
    ).toBe(true);

    // Next attempt succeeds -> sheet closes and app opens.
    await page.evaluate(`window.__failConsent = false; window.__consentGate = null;`);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`document.querySelector("dialog[open] .consent-actions") === null`))).toBe(true);
    await clearPageFetchPatch();
  }, 30_000);

  test("Sites retryable 500 shows failure Banner + Try again while 404 stays calm", async () => {
    let id = await installStatusMock("/api/v1/urn/gateway", 500, "server.failed");
    try {
      await page.go(`${origin}/sites`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector('.sites-list-pane .banner.failure[role="alert"] button')?.textContent?.trim() === "Try again"`),
        ),
      ).toBe(true);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: id });
    }

    id = await installStatusMock(`/api/v1/atoms/${hostId}/subtree`, 500, "server.failed");
    try {
      await page.go(`${origin}/sites/${hostId}`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector('.sites-detail-pane .banner.failure[role="alert"] button')?.textContent?.trim() === "Try again"`),
        ),
      ).toBe(true);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: id });
    }

    id = await installStatusMock("/api/v1/urn/gateway", 404, "atom.missing");
    try {
      await page.go(`${origin}/sites`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector('.sites-list-pane .empty-view') !== null && document.querySelector('.sites-list-pane .banner.failure') === null`),
        ),
      ).toBe(true);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: id });
    }
  }, 30_000);

  test("Atoms retryable 500 shows failure Banner + Try again while 403 stays calm Empty", async () => {
    let id = await installStatusMock(`/api/v1/atoms/${liveFolderId}/children`, 500, "server.failed");
    try {
      await page.go(`${origin}/atoms/${liveFolderId}`);
      expect(await page.until(`document.querySelector('button[aria-label="List"]') !== null`)).toBe(true);
      await page.evaluate(`document.querySelector('button[aria-label="List"]').click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector('.atoms-list-pane .banner.failure[role="alert"] button')?.textContent?.trim() === "Try again"`),
        ),
      ).toBe(true);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: id });
    }

    id = await installStatusMock(`/api/v1/atoms/${liveFolderId}/children`, 403, "permission.denied");
    try {
      await page.go(`${origin}/atoms/${liveFolderId}`);
      expect(await page.until(`document.querySelector('button[aria-label="List"]') !== null`)).toBe(true);
      await page.evaluate(`document.querySelector('button[aria-label="List"]').click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector('.atoms-list-pane .empty') !== null && document.querySelector('.atoms-list-pane .banner.failure') === null`),
        ),
      ).toBe(true);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: id });
    }
  }, 30_000);

  test("mid-load live folder notices coalesce into one follow-up refresh and skip folders the user left", async () => {
    const added = (await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.__holdFolder = ${JSON.stringify(liveFolderId)};
        window.__holdOnce = true;
        window.__childFetches = [];
        window.__releaseInitial = null;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/atoms/" + window.__holdFolder + "/children")) {
            window.__childFetches.push(Date.now());
            if (window.__holdOnce) {
              window.__holdOnce = false;
              const p = orig(input, init);
              await new Promise(resolve => { window.__releaseInitial = resolve; });
              return p;
            }
          }
          return orig(input, init);
        };
      })()`,
    })) as { identifier: string };

    try {
      const watchBefore = atom.watch.watchCount;
      await page.go(`${origin}/atoms/${liveFolderId}`);
      expect(await waitUntil(async () => page.evaluate<boolean>(`window.__releaseInitial !== null`))).toBe(true);
      expect(await waitUntil(async () => Promise.resolve(atom.watch.watchCount > watchBefore))).toBe(true);
      // Create two atoms while the initial /children fetch is held (two live notices mid-load).
      await req("POST", "/api/v1/atoms", { parent_id: liveFolderId, doc: { name: "ArrivedA.md", type: "atom.file.markdown", text: "a\n" } });
      await req("POST", "/api/v1/atoms", { parent_id: liveFolderId, doc: { name: "ArrivedB.md", type: "atom.file.markdown", text: "b\n" } });
      // timer-wait: allow watch hub 100 ms batch + WS delivery to reach browser while initial load is held
      await Bun.sleep(450);

      // Release held initial response -> must trigger exactly ONE follow-up refresh showing both new atoms!
      await page.evaluate(`window.__releaseInitial?.()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.body.textContent.includes("ArrivedA.md") && document.body.textContent.includes("ArrivedB.md")`),
        ),
      ).toBe(true);
      // timer-wait: confirm no extra duplicate refresh fires
      await Bun.sleep(450);
      const count = await page.evaluate<number>(`window.__childFetches.length`);
      expect(count).toBe(2);

      // Verify leaving a folder before its held load finishes causes ZERO follow-up refresh.
      const leftFolderId = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "LeftMidLoad", type: "atom.folder" } })).data!.id) as Id;
      await page.evaluate(`(() => {
        window.__holdFolder = ${JSON.stringify(leftFolderId)};
        window.__holdOnce = true;
        window.__childFetches = [];
        window.__releaseInitial = null;
      })()`);
      const watchBeforeLeft = atom.watch.watchCount;
      await page.evaluate(`history.pushState(null, "", ${JSON.stringify(`/atoms/${leftFolderId}`)}); dispatchEvent(new PopStateEvent("popstate"));`);
      expect(await waitUntil(async () => page.evaluate<boolean>(`window.__releaseInitial !== null`))).toBe(true);
      expect(await waitUntil(async () => Promise.resolve(atom.watch.watchCount > watchBeforeLeft))).toBe(true);
      await req("POST", "/api/v1/atoms", { parent_id: leftFolderId, doc: { name: "Ignored.md", type: "atom.file.markdown", text: "x\n" } });
      // timer-wait: let WS notice land while folder load is held
      await Bun.sleep(450);
      await page.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Home").click()`);
      expect(await page.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);
      await page.evaluate(`window.__releaseInitial?.()`);
      // timer-wait: confirm zero follow-up fetch runs for the left folder
      await Bun.sleep(500);
      const leftCount = await page.evaluate<number>(`window.__childFetches.length`);
      expect(leftCount).toBe(1);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier });
    }
  }, 45_000);

  test("Tiles Draft mark sits top-left clear of the dots button", async () => {
    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await page.until(`document.querySelector('button[aria-label="Tiles"]') !== null`)).toBe(true);
    await page.evaluate(`document.querySelector('button[aria-label="Tiles"]').click()`);
    expect(await page.until(`document.querySelector(".tile-draft") !== null && document.querySelector(".tile-dots-btn") !== null`)).toBe(true);
    const rects = await page.evaluate<{ draftLeft: number; draftRight: number; dotsLeft: number; wellLeft: number; wellRight: number }>(`(() => {
      const tile = [...document.querySelectorAll(".atom-tile")].find(t => t.querySelector(".tile-draft") !== null);
      const well = tile.querySelector(".atom-tile-well").getBoundingClientRect();
      const draft = tile.querySelector(".tile-draft").getBoundingClientRect();
      const dots = tile.querySelector(".tile-dots-btn").getBoundingClientRect();
      return { draftLeft: draft.left, draftRight: draft.right, dotsLeft: dots.left, wellLeft: well.left, wellRight: well.right };
    })()`);
    expect(rects.draftRight).toBeLessThan(rects.dotsLeft);
    expect(rects.draftLeft - rects.wellLeft).toBeLessThan(rects.wellRight - rects.draftRight);
  }, 30_000);

  test("List row dots button is aria-hidden", async () => {
    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await page.until(`document.querySelector('button[aria-label="List"]') !== null`)).toBe(true);
    await page.evaluate(`document.querySelector('button[aria-label="List"]').click()`);
    expect(await page.until(`document.querySelector(".atoms-list-row .row-dots-btn") !== null`)).toBe(true);
    const listDotsHidden = await page.evaluate<boolean>(`[...document.querySelectorAll(".atoms-list-row .row-dots-btn")].every(b => b.getAttribute("aria-hidden") === "true")`);
    expect(listDotsHidden).toBe(true);
  }, 30_000);

  test("VersionRuns vault error uses role=alert", async () => {
    await page.go(`${origin}/atoms/${regVerId}`);
    expect(await page.until(`document.querySelector('button[aria-label="About"]') !== null`)).toBe(true);
    await page.evaluate(`document.querySelector('button[aria-label="About"]').click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`[...document.querySelectorAll(".inspector button")].some(b => /Let run|Edit runs/i.test(b.textContent ?? ""))`))).toBe(true);
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/vault")) {
          return new Response(JSON.stringify({ error: "store.busy" }), { status: 503, headers: { "content-type": "application/json" } });
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await page.evaluate(`[...document.querySelectorAll(".inspector button")].find(b => /Let run|Edit runs/i.test(b.textContent ?? "")).click()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector("dialog[open] .vault-sheet-error") !== null`),
      ),
    ).toBe(true);
    const vaultErrRole = await page.evaluate<string | null>(`document.querySelector("dialog[open] .vault-sheet-error")?.getAttribute("role") ?? null`);
    expect(vaultErrRole).toBe("alert");
    await clearPageFetchPatch();
  }, 30_000);

  test("Home held-call failure settled row uses role=alert", async () => {
    await page.go(`${origin}/`);
    expect(await page.until(`[...document.querySelectorAll(".home-held-actions button")].some(b => b.textContent.trim() === "Move")`)).toBe(true);
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/held-calls/") && url.endsWith("/answer") && init?.method === "POST") {
          return new Response(JSON.stringify({ outcome: "failed", failure: "atom.missing" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await page.evaluate(`[...document.querySelectorAll(".home-held-actions button")].find(b => b.textContent.trim() === "Move").click()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector(".home-held-settled.failure") !== null`),
      ),
    ).toBe(true);
    const heldRole = await page.evaluate<string | null>(`document.querySelector(".home-held-settled.failure")?.getAttribute("role") ?? null`);
    expect(heldRole).toBe("alert");
    await clearPageFetchPatch();
  }, 30_000);

  test("Sites Load more keeps label with aria-busy while loading", async () => {
    const added = (await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.__sitesGate = null;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes(${JSON.stringify(`/api/v1/atoms/${gwRootId}/children`)})) {
            if (url.includes("after=page-2")) {
              await new Promise(resolve => { window.__sitesGate = resolve; });
              return new Response(JSON.stringify({ atoms: [], next: null }), { status: 200, headers: { "content-type": "application/json" } });
            }
            const res = await orig(input, init);
            const data = await res.json();
            return new Response(JSON.stringify({ ...data, next: "page-2" }), { status: res.status, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`,
    })) as { identifier: string };

    try {
      await page.go(`${origin}/sites`);
      expect(await page.until(`[...document.querySelectorAll(".sites-more button")].some(b => b.textContent.trim() === "Load more")`)).toBe(true);
      await page.evaluate(`document.querySelector(".sites-more button").click()`);
      expect(await waitUntil(async () => page.evaluate<boolean>(`window.__sitesGate !== null`))).toBe(true);
      const loadMoreState = await page.evaluate<{ text: string; busy: string | null }>(`(() => {
        const b = document.querySelector(".sites-more button");
        return { text: b?.textContent?.trim() ?? "", busy: b?.getAttribute("aria-busy") ?? null };
      })()`);
      expect(loadMoreState).toEqual({ text: "Load more", busy: "true" });
      await page.evaluate(`window.__sitesGate?.()`);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier });
    }
  }, 30_000);

  test("Explorer tree inline loading honors 100 ms delay before showing Loading…", async () => {
    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await page.until(`document.querySelector('button[aria-label="Explorer"]') !== null`)).toBe(true);
    await page.evaluate(`document.querySelector('button[aria-label="Explorer"]').click()`);
    expect(await page.until(`document.querySelector(".explorer-tree") !== null`)).toBe(true);
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__treeGate = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes(${JSON.stringify(`/api/v1/atoms/${delayFolderId}/children`)})) {
          const p = window.__origFetch(input, init);
          await new Promise(resolve => { window.__treeGate = resolve; });
          return p;
        }
        return window.__origFetch(input, init);
      };
    })()`);
    const earlyState = await page.evaluate<{ present: boolean; text: string }>(`(async () => {
      const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("SlowSub"));
      row.querySelector(".tree-twisty")?.click();
      await new Promise(r => requestAnimationFrame(r));
      const el = document.querySelector(".tree-loading-row");
      return { present: el !== null, text: el?.textContent?.trim() ?? "" };
    })()`);
    expect(earlyState).toEqual({ present: true, text: "" });
    expect(await waitUntil(async () => page.evaluate<boolean>(`window.__treeGate !== null`))).toBe(true);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector(".tree-loading-row")?.textContent?.trim() === "Loading…"`),
      ),
    ).toBe(true);
    await page.evaluate(`window.__treeGate?.()`);
    await clearPageFetchPatch();
  }, 30_000);

  test("⌘K opened from Home before Atoms loads sizes Bin icon matching its neighbour rows", async () => {
    await page.go(`${origin}/`);
    expect(await page.until(`document.querySelector("h1.home-title") !== null && document.querySelector(".side-search") !== null`)).toBe(true);
    await page.evaluate(`(() => {
      const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true }));
    })()`);
    expect(await page.until(`document.querySelector(".find-box") !== null`)).toBe(true);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`["Bin", "Sites", "Activity", "Vault", "Settings"].every(name => [...document.querySelectorAll('#find-listbox [role="option"]')].some(o => (o.querySelector(".row-title")?.textContent?.trim() ?? o.textContent.trim()) === name))`),
      ),
    ).toBe(true);

    const measured = await page.evaluate<{
      binSvgW: number;
      binSvgH: number;
      binRowH: number;
      singleLineHeights: Record<string, number>;
      neighbourVisible: Record<string, boolean>;
      maxNeighbourSvgW: number;
    }>(`(() => {
      const box = document.querySelector("#find-listbox").getBoundingClientRect();
      const opts = [...document.querySelectorAll('#find-listbox [role="option"]')];
      const byName = name => opts.find(o => (o.querySelector(".row-title")?.textContent?.trim() ?? o.textContent.trim()) === name);
      const bin = byName("Bin");
      const binSvg = bin.querySelector("svg").getBoundingClientRect();
      const binRow = bin.getBoundingClientRect();
      const singleLineHeights = {};
      const neighbourVisible = {};
      let maxNeighbourSvgW = 0;
      for (const name of ["Sites", "Activity", "Vault", "Settings"]) {
        const el = byName(name);
        const r = el.getBoundingClientRect();
        if (name !== "Vault") singleLineHeights[name] = Math.round(r.height);
        neighbourVisible[name] = r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
        const svg = el.querySelector("svg");
        if (svg) maxNeighbourSvgW = Math.max(maxNeighbourSvgW, Math.round(svg.getBoundingClientRect().width));
      }
      return {
        binSvgW: Math.round(binSvg.width),
        binSvgH: Math.round(binSvg.height),
        binRowH: Math.round(binRow.height),
        singleLineHeights,
        neighbourVisible,
        maxNeighbourSvgW,
      };
    })()`);

    expect(measured.binSvgW).toBeLessThanOrEqual(24);
    expect(measured.binSvgH).toBeLessThanOrEqual(24);
    if (measured.maxNeighbourSvgW > 0) {
      expect(Math.abs(measured.binSvgW - measured.maxNeighbourSvgW)).toBeLessThanOrEqual(4);
    }
    for (const [name, h] of Object.entries(measured.singleLineHeights)) {
      expect([name, Math.abs(measured.binRowH - h) <= 4]).toEqual([name, true]);
    }
    for (const [name, vis] of Object.entries(measured.neighbourVisible)) {
      expect([name, vis]).toEqual([name, true]);
    }
  }, 30_000);

  test("consent sheet allows refusing while apps check or POST open is held and drops late answers", async () => {
    const docId = ((await req("POST", "/api/v1/atoms", {
      parent_id: adaDir,
      doc: { name: "RefuseCheckDoc", type: "atom", text: "hi" },
    })).data!.id) as Id;

    await page.go(`${origin}/atoms/${docId}`);
    expect(await page.until(`document.querySelector(".explorer-unconsented button") !== null`)).toBe(true);
    await untilLaidOut(page, ".explorer-unconsented button");
    await page.evaluate(`document.querySelector(".explorer-unconsented button").click()`);
    expect(await page.until(`document.querySelector("dialog[open] .consent-actions") !== null`)).toBe(true);

    // 1. Refuse ("Don’t allow") while GET /api/v1/apps?for=... is held.
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__checkGate = null;
      window.__openGate = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/apps?for=")) {
          const p = window.__origFetch(input, init);
          await new Promise(resolve => { window.__checkGate = resolve; });
          return p;
        }
        if (url.includes("/api/v1/apps/") && url.endsWith("/open")) {
          const p = window.__origFetch(input, init);
          await new Promise(resolve => { window.__openGate = resolve; });
          return p;
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`window.__checkGate !== null`))).toBe(true);
    const refuseEnabledCheck = await page.evaluate<boolean>(`![...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Don’t allow").disabled`);
    expect(refuseEnabledCheck).toBe(true);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Don’t allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`document.querySelector("dialog[open]") === null`))).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector(".shell")?.hasAttribute("inert") === false`)).toBe(true);
    await page.evaluate(`window.__checkGate?.()`);
    // timer-wait: confirm late /apps answer does not re-open consent or app
    await Bun.sleep(150);
    expect(await page.evaluate<boolean>(`document.querySelector("dialog[open]") === null && document.querySelector(".app-band") === null`)).toBe(true);

    // 2. Refuse ("Don’t allow") while POST /api/v1/apps/.../open is held.
    await clearPageFetchPatch();
    await page.go(`${origin}/atoms/${docId}`);
    expect(await page.until(`document.querySelector(".explorer-unconsented button") !== null`)).toBe(true);
    await untilLaidOut(page, ".explorer-unconsented button");
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__openGate = null;
      window.__holdOpen = false;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (window.__holdOpen && url.includes("/api/v1/apps/") && url.endsWith("/open")) {
          const p = window.__origFetch(input, init);
          await new Promise(resolve => { window.__openGate = resolve; });
          return p;
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await page.evaluate(`document.querySelector(".explorer-unconsented button").click()`);
    expect(await page.until(`document.querySelector("dialog[open] .consent-actions") !== null`)).toBe(true);
    await page.evaluate(`window.__holdOpen = true;`);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`window.__openGate !== null`))).toBe(true);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Don’t allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`document.querySelector("dialog[open]") === null`))).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector(".shell")?.hasAttribute("inert") === false`)).toBe(true);
    await page.evaluate(`window.__openGate?.()`);
    // timer-wait: confirm late /open response opens nothing
    await Bun.sleep(150);
    expect(await page.evaluate<boolean>(`document.querySelector("dialog[open]") === null && document.querySelector(".app-band") === null`)).toBe(true);
    await clearPageFetchPatch();
  }, 30_000);

  test("consent sheet closes cleanly on double Escape while POST open is held", async () => {
    const docId = ((await req("POST", "/api/v1/atoms", {
      parent_id: adaDir,
      doc: { name: "EscapeDoc", type: "atom", text: "hi" },
    })).data!.id) as Id;

    await page.go(`${origin}/atoms/${docId}`);
    expect(await page.until(`document.querySelector(".explorer-unconsented button") !== null`)).toBe(true);
    await untilLaidOut(page, ".explorer-unconsented button");
    await page.evaluate(`document.querySelector(".explorer-unconsented button").click()`);
    expect(await page.until(`document.querySelector("dialog[open] .consent-actions") !== null`)).toBe(true);

    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__openGate = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/apps/") && url.endsWith("/open")) {
          const p = window.__origFetch(input, init);
          await new Promise(resolve => { window.__openGate = resolve; });
          return p;
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`window.__openGate !== null`))).toBe(true);

    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });

    expect(await waitUntil(async () => page.evaluate<boolean>(`document.querySelector("dialog[open]") === null`))).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector(".shell")?.hasAttribute("inert") === false`)).toBe(true);
    await page.evaluate(`window.__openGate?.()`);
    // timer-wait: confirm late /open response opens nothing after double Escape
    await Bun.sleep(150);
    expect(await page.evaluate<boolean>(`document.querySelector("dialog[open]") === null && document.querySelector(".app-band") === null`)).toBe(true);
    await clearPageFetchPatch();
  }, 30_000);

  test("consent sheet closes on success after live rename during held POST, and stays open when grants grow", async () => {
    const renameDocId = ((await req("POST", "/api/v1/atoms", {
      parent_id: adaDir,
      doc: { name: "RenameBefore", type: "atom", text: "hi" },
    })).data!.id) as Id;

    const watchBefore = atom.watch.watchCount;
    await page.go(`${origin}/atoms/${renameDocId}`);
    expect(await page.until(`document.querySelector(".explorer-unconsented button") !== null`)).toBe(true);
    expect(await waitUntil(async () => Promise.resolve(atom.watch.watchCount > watchBefore))).toBe(true);
    await untilLaidOut(page, ".explorer-unconsented button");
    await page.evaluate(`document.querySelector(".explorer-unconsented button").click()`);
    expect(await page.until(`document.querySelector("dialog[open] .consent-title")?.textContent?.includes("RenameBefore") === true`)).toBe(true);

    // 1. Grant expansion during GET /api/v1/apps?for=... keeps the refreshed sheet open.
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__expandOnce = true;
      window.__openGate = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (window.__expandOnce && url.includes("/api/v1/apps?for=")) {
          window.__expandOnce = false;
          const res = await window.__origFetch(input, init);
          const data = await res.json();
          const apps = (data.apps ?? []).map(a => a.name === "viewer" ? { ...a, grants: [...a.grants, "atom.delete"] } : a);
          return new Response(JSON.stringify({ ...data, apps }), { status: res.status, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/v1/apps/") && url.endsWith("/open")) {
          const p = window.__origFetch(input, init);
          await new Promise(resolve => { window.__openGate = resolve; });
          return p;
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Allow").click()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector("dialog[open]")?.textContent?.includes("remove things in it") === true`),
      ),
    ).toBe(true);
    expect(await page.evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`)).toBe("Don’t allow");

    // 2. Rename atom while POST /open is held -> live-sync updates the sheet -> releasing 200 closes it cleanly.
    await page.evaluate(`[...document.querySelectorAll("dialog[open] .consent-actions button")].find(b => b.textContent.trim() === "Allow").click()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`window.__openGate !== null`))).toBe(true);
    const cur = (await atom.kernel.reading(tx => tx.get(renameDocId)))!;
    await atom.kernel.update(renameDocId, { doc: { ...cur.doc, name: "RenameAfter" } }, adaId);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector("dialog[open] .consent-title")?.textContent?.includes("RenameAfter") === true`),
      ),
    ).toBe(true);
    await page.evaluate(`window.__openGate?.()`);
    expect(await waitUntil(async () => page.evaluate<boolean>(`document.querySelector("dialog[open]") === null`))).toBe(true);
    await clearPageFetchPatch();
  }, 30_000);

  test("Explorer expanded folder shows inline retryable failure row on 500 and calm row on 403", async () => {
    const fail500Id = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "ErrFive", type: "atom.folder" } })).data!.id) as Id;
    await req("POST", "/api/v1/atoms", { parent_id: fail500Id, doc: { name: "Recovered.md", type: "atom.file.markdown", text: "ok\n" } });
    const fail403Id = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "ErrFour", type: "atom.folder" } })).data!.id) as Id;

    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await page.until(`document.querySelector('button[aria-label="Explorer"]') !== null`)).toBe(true);
    await page.evaluate(`document.querySelector('button[aria-label="Explorer"]').click()`);
    expect(await page.until(`document.querySelector(".explorer-tree") !== null`)).toBe(true);

    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__fail500 = true;
      window.__retried = [];
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes(${JSON.stringify(`/api/v1/atoms/${fail500Id}/children`)})) {
          window.__retried.push("500");
          if (window.__fail500) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
        }
        if (url.includes(${JSON.stringify(`/api/v1/atoms/${fail403Id}/children`)})) {
          window.__retried.push("403");
          return new Response(JSON.stringify({ error: "permission.denied" }), { status: 403, headers: { "content-type": "application/json" } });
        }
        return window.__origFetch(input, init);
      };
    })()`);

    // Expand 500 folder -> shows role="alert" row with "Try again"; clicking retries ONLY that folder.
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ErrFive"));
      row.querySelector(".tree-twisty")?.click();
    })()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector('.tree-failed-row[role="alert"] button')?.textContent?.trim() === "Try again"`),
      ),
    ).toBe(true);

    // Expand 403 folder -> shows calm row (no alert, no Try again).
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ErrFour"));
      row.querySelector(".tree-twisty")?.click();
    })()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector('.tree-failed-row.calm') !== null && document.querySelector('.tree-failed-row.calm button') === null && !document.querySelector('.tree-failed-row.calm').hasAttribute('role')`),
      ),
    ).toBe(true);

    await page.evaluate(`window.__retried = []; window.__fail500 = false; document.querySelector('.tree-failed-row[role="alert"] button').click();`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector(".explorer-tree").textContent.includes("Recovered.md")`),
      ),
    ).toBe(true);
    expect(await page.evaluate<string[]>(`window.__retried`)).toEqual(["500"]);
    await clearPageFetchPatch();
  }, 30_000);
});

// #309: Chrome end-to-end tests covering plain user-facing shell fixes:
// - Agent keys rendered with shared `.ld-card` styling (no unstyled browser bullets).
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
      cardBg: string;
      groundBg: string;
      removeLabel: string | null;
    }>(`(() => {
      const ul = document.querySelector('ul[aria-labelledby="agent-keys"]');
      const li = ul?.querySelector("li");
      const btn = li?.querySelector("button");
      const probe = document.createElement("div");
      probe.style.background = "var(--pane)";
      document.body.appendChild(probe);
      const paneBg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        isCardList: ul?.classList.contains("ld-card-list") === true,
        hasCard: li?.classList.contains("ld-card") === true,
        listStyleType: ul ? getComputedStyle(ul).listStyleType : "",
        borderTopWidth: li ? getComputedStyle(li).borderTopWidth : "0px",
        cardBg: li ? getComputedStyle(li).backgroundColor : "",
        groundBg: paneBg,
        removeLabel: btn?.getAttribute("aria-label") ?? null,
      };
    })()`);
    expect(st.isCardList).toBe(true);
    expect(st.hasCard).toBe(true);
    expect(st.listStyleType).toBe("none");
    expect(st.borderTopWidth).not.toBe("0px");
    expect(st.cardBg).toBe(st.groundBg);
    expect(st.removeLabel).toBe("Remove key Laptop Key");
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
      binSvgColor: string;
      binTitleLeft: number;
      binRowH: number;
      singleLineHeights: Record<string, number>;
      neighbourVisible: Record<string, boolean>;
      neighbourSvgW: Record<string, number>;
      neighbourSvgColor: Record<string, string>;
      neighbourTitleLeft: Record<string, number>;
    }>(`(() => {
      const box = document.querySelector("#find-listbox").getBoundingClientRect();
      const opts = [...document.querySelectorAll('#find-listbox [role="option"]')];
      const byName = name => opts.find(o => (o.querySelector(".row-title")?.textContent?.trim() ?? o.textContent.trim()) === name);
      const bin = byName("Bin");
      const binSvgEl = bin.querySelector("svg");
      const binSvg = binSvgEl.getBoundingClientRect();
      const binTitle = bin.querySelector(".row-title").getBoundingClientRect();
      const binRow = bin.getBoundingClientRect();
      const singleLineHeights = {};
      const neighbourVisible = {};
      const neighbourSvgW = {};
      const neighbourSvgColor = {};
      const neighbourTitleLeft = {};
      for (const name of ["Sites", "Activity", "Vault", "Settings"]) {
        const el = byName(name);
        const r = el.getBoundingClientRect();
        if (name !== "Vault") singleLineHeights[name] = Math.round(r.height);
        neighbourVisible[name] = r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
        const svg = el.querySelector("svg");
        if (svg) {
          neighbourSvgW[name] = Math.round(svg.getBoundingClientRect().width);
          neighbourSvgColor[name] = getComputedStyle(svg).color;
        }
        neighbourTitleLeft[name] = Math.round(el.querySelector(".row-title").getBoundingClientRect().left);
      }
      return {
        binSvgW: Math.round(binSvg.width),
        binSvgH: Math.round(binSvg.height),
        binSvgColor: getComputedStyle(binSvgEl).color,
        binTitleLeft: Math.round(binTitle.left),
        binRowH: Math.round(binRow.height),
        singleLineHeights,
        neighbourVisible,
        neighbourSvgW,
        neighbourSvgColor,
        neighbourTitleLeft,
      };
    })()`);

    expect(measured.binSvgW).toBeLessThanOrEqual(24);
    expect(measured.binSvgH).toBeLessThanOrEqual(24);
    for (const [name, w] of Object.entries(measured.neighbourSvgW)) {
      expect([name, measured.binSvgW]).toEqual([name, w]);
    }
    for (const [name, c] of Object.entries(measured.neighbourSvgColor)) {
      expect([name, measured.binSvgColor]).toEqual([name, c]);
    }
    for (const [name, left] of Object.entries(measured.neighbourTitleLeft)) {
      expect([name, measured.binTitleLeft]).toEqual([name, left]);
    }
    for (const [name, h] of Object.entries(measured.singleLineHeights)) {
      expect([name, Math.abs(measured.binRowH - h) <= 4]).toEqual([name, true]);
    }
    for (const [name, vis] of Object.entries(measured.neighbourVisible)) {
      expect([name, vis]).toEqual([name, true]);
    }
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

    // Expand 500 folder -> shows role="alert" row with short "Didn’t load" text, full SR text, compact height on mouse, and "Try again".
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ErrFive"));
      row.querySelector(".tree-twisty")?.click();
    })()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector('.tree-failed-row[role="alert"] button')?.textContent?.trim() === "Try again"`),
      ),
    ).toBe(true);
    const errFive = await page.evaluate<{ short: string; srLen: number; btnH: number; fine: boolean }>(`(() => {
      const row = document.querySelector('.tree-failed-row[role="alert"]');
      return {
        short: row.querySelector(".tree-failed-text")?.textContent?.trim() ?? "",
        srLen: row.querySelector(".visually-hidden")?.textContent?.trim().length ?? 0,
        btnH: Math.round(row.querySelector("button").getBoundingClientRect().height),
        fine: window.matchMedia("(hover: hover) and (pointer: fine)").matches,
      };
    })()`);
    expect(errFive.short).toBe("Didn’t load");
    expect(errFive.srLen).toBeGreaterThan(errFive.short.length);
    expect(errFive.btnH).toBeLessThanOrEqual(errFive.fine ? 32 : 44);

    // Expand 403 folder -> shows calm row ("You can’t see inside", no alert, no Try again).
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ErrFour"));
      row.querySelector(".tree-twisty")?.click();
    })()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector('.tree-failed-row.calm') !== null && document.querySelector('.tree-failed-row.calm button') === null && !document.querySelector('.tree-failed-row.calm').hasAttribute('role')`),
      ),
    ).toBe(true);
    const errFourShort = await page.evaluate<string>(`document.querySelector('.tree-failed-row.calm .tree-failed-text')?.textContent?.trim() ?? ""`);
    expect(errFourShort).toBe("You can’t see inside");

    // Retry only retries the 500 folder, and focus returns to that folder row on success.
    await page.evaluate(`(() => { window.__retried = []; window.__fail500 = false; const btn = document.querySelector('.tree-failed-row[role="alert"] button'); btn.focus(); btn.click(); })()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector(".explorer-tree").textContent.includes("Recovered.md")`),
      ),
    ).toBe(true);
    expect(await page.evaluate<string[]>(`window.__retried`)).toEqual(["500"]);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(fail500Id)}`),
      ),
    ).toBe(true);
    await clearPageFetchPatch();
  }, 30_000);

  test("Explorer top folder failing in mineOnly mode shows failure Banner and no failed row", async () => {
    const rootsMock = (await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/roots")) {
            return new Response(JSON.stringify({ atoms: [] }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (url.includes(${JSON.stringify(`/api/v1/atoms/${adaDir}/children`)})) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`,
    })) as { identifier: string };
    try {
      await page.go(`${origin}/atoms`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector('.explorer-tree-pane .banner.failure[role="alert"] button')?.textContent?.trim() === "Try again"`),
        ),
      ).toBe(true);
      expect(await page.evaluate<boolean>(`document.querySelector('.tree-failed-row') === null`)).toBe(true);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: rootsMock.identifier });
    }
  }, 30_000);

  test("Explorer under Changed order keeps loaded rows and shows trailing retryable failed row after 500", async () => {
    const keptFolderId = ((await req("POST", "/api/v1/atoms", { parent_id: adaDir, doc: { name: "KeptSortFolder", type: "atom.folder" } })).data!.id) as Id;
    await req("POST", "/api/v1/atoms", { parent_id: keptFolderId, doc: { name: "KeptChild.md", type: "atom.file.markdown", text: "kept\n" } });

    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await page.until(`document.querySelector('button[aria-label="Explorer"]') !== null`)).toBe(true);
    await page.evaluate(`document.querySelector('button[aria-label="Explorer"]').click()`);
    expect(await page.until(`document.querySelector(".explorer-tree") !== null`)).toBe(true);

    // First load of KeptSortFolder returns KeptChild.md with next="page-2" (so sortLoaded is false).
    // Subsequent sort-load requests fail with 500 until recovered.
    await page.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__keptStep = "first";
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes(${JSON.stringify(`/api/v1/atoms/${keptFolderId}/children`)})) {
          if (window.__keptStep === "first") {
            window.__keptStep = "fail";
            const res = await window.__origFetch(input, init);
            const data = await res.json();
            return new Response(JSON.stringify({ ...data, next: "page-2" }), { status: res.status, headers: { "content-type": "application/json" } });
          }
          if (window.__keptStep === "fail") {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
        }
        return window.__origFetch(input, init);
      };
    })()`);

    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("KeptSortFolder"));
      row.querySelector(".tree-twisty")?.click();
    })()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("KeptChild.md") === true`),
      ),
    ).toBe(true);

    // Switch to List -> click Changed header -> switch back to Explorer (triggers needsSortAll fetch keeping KeptChild.md).
    await page.evaluate(`document.querySelector('button[aria-label="List"]').click()`);
    expect(await page.until(`[...document.querySelectorAll(".list-col-btn")].some(b => b.textContent?.startsWith("Changed"))`)).toBe(true);
    await page.evaluate(`[...document.querySelectorAll(".list-col-btn")].find(b => b.textContent?.startsWith("Changed")).click()`);
    await page.evaluate(`document.querySelector('button[aria-label="Explorer"]').click()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector('.tree-failed-row[role="alert"] button')?.textContent?.trim() === "Try again"`),
      ),
    ).toBe(true);

    const treeOrder = await page.evaluate<{ hasKept: boolean; keptBeforeFailed: boolean }>(`(() => {
      const tree = document.querySelector(".explorer-tree");
      const items = [...tree.querySelectorAll(".vlist-item")];
      const keptIdx = items.findIndex(el => el.textContent.includes("KeptChild.md"));
      const failIdx = items.findIndex(el => el.querySelector('.tree-failed-row[role="alert"]') !== null);
      return { hasKept: keptIdx !== -1, keptBeforeFailed: keptIdx !== -1 && failIdx > keptIdx };
    })()`);
    expect(treeOrder).toEqual({ hasKept: true, keptBeforeFailed: true });

    // Recover and retry -> failed row clears while kept child remains visible.
    await page.evaluate(`window.__keptStep = "ok"; document.querySelector('.tree-failed-row[role="alert"] button').click();`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`document.querySelector('.tree-failed-row') === null && document.querySelector(".explorer-tree")?.textContent?.includes("KeptChild.md") === true`),
      ),
    ).toBe(true);
    await clearPageFetchPatch();
    await req("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
  }, 30_000);
});

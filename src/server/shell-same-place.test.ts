// UX22: every place shares the same leading edges and measures (kept in shared parts, never in a view).
// Also checks You while loading vs failed (no Sign out flash while loading, TopBar stands still)
// and that the phone You tab stays lit in Activity.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, holdTimers, nextFrames, openChrome, requireChromeInCi, resize, shellReady, showPasswordSignIn, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX22: CI has no Chrome to check shared place alignment");
const log: Log = { info: () => {}, error: () => {} };

const ADMIN = { name: "Ada", password: "ada-same-place-password-123" };

let atom: Started;
let page: Page | null = null;
let origin: string;
let siteId: Id;
let adaId: Id;
let adaDir: Id;
let adaAgentId: Id;
let adaCookie = "";
let adaGuard = "";

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; bearer?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, data: ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown> };
}

async function signIn(p: Page, base = origin): Promise<void> {
  await p.send("Network.clearBrowserCookies");
  await p.go(`${base}/`);
  expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
  await showPasswordSignIn(p);
  await p.evaluate(`(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    const n = document.querySelector('.sign-in input[name="name"]');
    const pw = document.querySelector('.sign-in input[name="password"]');
    setter.call(n, ${JSON.stringify(ADMIN.name)});
    n.dispatchEvent(new Event("input", { bubbles: true }));
    setter.call(pw, ${JSON.stringify(ADMIN.password)});
    pw.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('.sign-in button[type="submit"]').click();
  })()`);
  expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { watch: { batchMs: 30, lookMs: 200 } });
  origin = `http://localhost:${atom.port}`;
  const su = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { host: new URL(origin).host, origin, "content-type": "application/json" },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADMIN.name, password: ADMIN.password }),
  });
  expect(su.status).toBe(201);
  adaCookie = (su.headers.get("set-cookie") ?? "").split(";")[0]!;
  const suData = (await su.json()) as { user: { id: Id }; guard: string };
  adaId = suData.user.id;
  adaGuard = suData.guard;
  adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

  // Seed one host under gateway, one vault secret, one note to delete into Bin, and one agent with a held call.
  const gw = (await atom.kernel.byUrn("gateway"))!.id;
  const siteRes = await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: gw, doc: { name: "site.localhost", type: "gateway.host" } } });
  expect(siteRes.status).toBe(201);
  siteId = String(siteRes.data.id) as Id;
  expect((await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: siteId, doc: { name: "docs", type: "gateway.address", serves: { redirect: { to: "/guide/", status: 301 } } } } })).status).toBe(201);
  expect((await apiReq("PUT", "/api/v1/vault/api_token", { cookie: adaCookie, guard: adaGuard, body: { value: "tok-val-123", current: ADMIN.password } })).status).toBe(201);
  const note = await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: adaDir, doc: { name: "old-note.md", type: "atom.file.markdown", text: "bye" } } });
  expect(note.status).toBe(201);
  expect((await apiReq("DELETE", `/api/v1/atoms/${String(note.data.id)}?bin=required`, { cookie: adaCookie, guard: adaGuard })).status).toBe(200);
  const ag = await apiReq("POST", "/api/v1/me/agents", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { name: "Helper", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"], current: ADMIN.password },
  });
  expect(ag.status).toBe(201);
  adaAgentId = String(ag.data.id) as Id;
  const key = await apiReq("POST", `/api/v1/me/agents/${String(ag.data.id)}/keys`, {
    cookie: adaCookie,
    guard: adaGuard,
    body: { name: "k1", current: ADMIN.password },
  });
  const arch = await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: adaDir, doc: { name: "Archive", type: "atom.folder" } } });
  const moveNote = await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: adaDir, doc: { name: "move-me.md", type: "atom.file.markdown", text: "x" } } });
  expect((await apiReq("POST", `/api/v1/atoms/${String(moveNote.data.id)}/move`, { bearer: String(key.data.token), body: { parent_id: String(arch.data.id) } })).status).toBe(202);

  page = await openChrome(chrome);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("UX22: shared leading edges, loading You bar, and phone Activity tab", () => {
  test("UX22: shared edges, typography, grounds, Sign out, Bin both-sections alignment, and phone You tab in Activity match tokens", async () => {
    const p = page!;
    await signIn(p);

    const readTokens = () =>
      p.evaluate<{
        space2: number;
        space3: number;
        space4: number;
        space5: number;
        textBody: string;
        textSmall: string;
        ground: string;
        pane: string;
        soft: string;
      }>(`(() => {
        const probe = document.createElement("div");
        probe.style.position = "absolute";
        probe.style.visibility = "hidden";
        document.body.append(probe);
        const px = v => { probe.style.width = "var(" + v + ")"; return Math.round(probe.getBoundingClientRect().width); };
        const fs = v => { probe.style.fontSize = "var(" + v + ")"; return getComputedStyle(probe).fontSize; };
        const col = v => { probe.style.color = "var(" + v + ")"; return getComputedStyle(probe).color; };
        const out = {
          space2: px("--space-2"),
          space3: px("--space-3"),
          space4: px("--space-4"),
          space5: px("--space-5"),
          textBody: fs("--text-body"),
          textSmall: fs("--text-small"),
          ground: col("--ground"),
          pane: col("--pane"),
          soft: col("--soft"),
        };
        probe.remove();
        return out;
      })()`);

    const measureRow = async (path: string, rowSel: string, iconSel: string, nameSel: string, mobile: boolean) => {
      await p.go(`${origin}${path}`);
      expect(await p.until(`document.querySelector(${JSON.stringify(rowSel)}) !== null`)).toBe(true);
      await nextFrames(p, 2);
      return await p.evaluate<{
        iconX: number | null;
        iconW: number;
        nameX: number;
        nameSize: string;
        nameWeight: string;
        current: boolean;
        stateSize: string | null;
        stateColor: string | null;
        listBg: string;
        detailBg: string | null;
        pageBg: string;
        signOutX: number | null;
      }>(`(() => {
        const row = document.querySelector(${JSON.stringify(rowSel)});
        const icon = row?.querySelector(${JSON.stringify(iconSel)});
        const name = row?.querySelector(${JSON.stringify(nameSel)});
        const state = row?.querySelector(".ld-entry-state");
        const side = document.querySelector(".side-bar");
        const sideRight = side ? Math.round(side.getBoundingClientRect().right) : 0;
        const listEl = document.querySelector(${mobile ? '".ld-phone-group"' : '".ld-list-pane"'});
        const detailEl = document.querySelector(${mobile ? '".ld-phone-detail-pane"' : '".ld-detail-pane"'});
        const signOutBtn = document.querySelector(".you-sign-out button");
        const iconRect = icon ? icon.getBoundingClientRect() : null;
        const nameCs = name ? getComputedStyle(name) : null;
        const stateCs = state ? getComputedStyle(state) : null;
        return {
          iconX: iconRect ? Math.round(iconRect.left - sideRight) : null,
          iconW: iconRect ? Math.round(iconRect.width) : 0,
          nameX: Math.round((name?.getBoundingClientRect().left ?? -1) - sideRight),
          nameSize: nameCs?.fontSize ?? "",
          nameWeight: nameCs?.fontWeight ?? "",
          current: row?.getAttribute("aria-current") === "page",
          stateSize: stateCs?.fontSize ?? null,
          stateColor: stateCs?.color ?? null,
          listBg: listEl ? getComputedStyle(listEl).backgroundColor : "",
          detailBg: detailEl ? getComputedStyle(detailEl).backgroundColor : null,
          pageBg: (() => {
            let cur = document.querySelector(".ld-phone-list-pane") ?? document.body;
            while (cur && getComputedStyle(cur).backgroundColor === "rgba(0, 0, 0, 0)") cur = cur.parentElement;
            return cur ? getComputedStyle(cur).backgroundColor : "";
          })(),
          signOutX: signOutBtn ? Math.round(signOutBtn.getBoundingClientRect().left - sideRight) : null,
        };
      })()`);
    };

    const places: Array<[string, string]> = [
      ["waiting", "/waiting"],
      ["activity", "/activity/agents"],
      ["sites", "/sites"],
      ["vault", "/vault"],
      ["you", "/you"],
      ["settings", "/settings"],
    ];

    for (const [w, h, mobile] of [[1280, 800, false], [390, 844, true]] as const) {
      await resize(p, { width: w, height: h, mobile }, shellReady(h));
      const tok = await readTokens();
      const rowSel = mobile ? ".ld-phone-row" : ".ld-entry";
      const iconSel = ".ld-entry-icon svg, .ld-entry-icon";
      const nameSel = ".ld-entry-title";
      const expectedLeadX = mobile ? tok.space4 + 1 + tok.space4 : tok.space2 + tok.space3;
      let seenSecondLine = 0;

      for (const [name, path] of places) {
        const m = await measureRow(path, rowSel, iconSel, nameSel, mobile);
        const leadX = m.iconX ?? m.nameX;
        expect(leadX, `${name} lead X at ${w}`).toBe(expectedLeadX);
        if (m.iconX !== null) {
          expect(m.nameX, `${name} name X at ${w}`).toBe(expectedLeadX + m.iconW + tok.space3);
        }
        expect(m.nameSize, `${name} name size at ${w}`).toBe(tok.textBody);
        expect(m.nameWeight, `${name} name weight at ${w}`).toBe(m.current && !mobile ? "600" : "500");
        if (m.stateSize !== null) {
          seenSecondLine++;
          expect(m.stateSize, `${name} detail size at ${w}`).toBe(tok.textSmall);
          expect(m.stateColor, `${name} detail color at ${w}`).toBe(tok.soft);
        }
        if (mobile) {
          expect(m.pageBg, `${name} phone page bg`).toBe(tok.ground);
          expect(m.listBg, `${name} phone card bg`).toBe(tok.pane);
        } else {
          expect(m.listBg, `${name} list pane bg`).toBe(tok.ground);
          if (m.detailBg !== null) expect(m.detailBg, `${name} detail pane bg`).toBe(tok.pane);
        }
        if (name === "you") {
          const expectedSignOut = mobile ? tok.space4 : tok.space2;
          expect(m.signOutX, `Sign out left X at ${w}`).toBe(expectedSignOut);
        }
      }
      expect(seenSecondLine, `at least one second line measured at ${w}`).toBeGreaterThan(0);

      // Sites' address row name stands at weight 500.
      await p.go(`${origin}/sites/${siteId}`);
      expect(await p.until(`document.querySelector(".address-name") !== null`)).toBe(true);
      expect(await p.evaluate<string>(`getComputedStyle(document.querySelector(".address-name")).fontWeight`)).toBe("500");

      if (mobile) {
        await p.go(`${origin}/activity`);
        expect(await p.until(`document.querySelector(".tab-bar") !== null`)).toBe(true);
        const lit = await p.evaluate<string | null>(`document.querySelector('.tab-bar .tab[aria-current="page"]')?.textContent?.trim() ?? null`);
        expect(lit).toBe("You");
      }
    }

    // Group headings in Vault, You, Settings, and Home match exact token offsets at 1280 and 390.
    const measureHeadingText = async (path: string, headingSel: string, paneSel: string) => {
      await p.go(`${origin}${path}`);
      expect(await p.until(`document.querySelector(${JSON.stringify(headingSel)}) !== null && document.querySelector(${JSON.stringify(paneSel)}) !== null`)).toBe(true);
      await nextFrames(p, 2);
      return await p.evaluate<number>(`(() => {
        const h = document.querySelector(${JSON.stringify(headingSel)});
        const pEl = document.querySelector(${JSON.stringify(paneSel)});
        const padLeft = parseFloat(getComputedStyle(h).paddingLeft) || 0;
        return Math.round(h.getBoundingClientRect().left + padLeft - pEl.getBoundingClientRect().left);
      })()`);
    };

    for (const [w, h, mobile] of [[1280, 800, false], [390, 844, true]] as const) {
      await resize(p, { width: w, height: h, mobile }, shellReady(h));
      const tok = await readTokens();
      const detailPane = mobile ? ".ld-phone-detail-pane" : ".ld-detail-pane";
      const youPath = mobile ? "/you/account" : "/you";
      const expectedHeadingX = (mobile ? tok.space4 : tok.space5) + tok.space4;
      const measured = {
        vault: await measureHeadingText("/vault/api_token", "#vault-versions-heading", detailPane),
        you: await measureHeadingText(youPath, "#you-signing-in", detailPane),
        settings: await measureHeadingText("/settings/apps", "#settings-apps-builtin", detailPane),
        home: await measureHeadingText("/", ".home .section-heading", '[data-pane="home"]'),
      };
      expect(measured, `heading text X at ${w}`).toEqual({
        vault: expectedHeadingX,
        you: expectedHeadingX,
        settings: expectedHeadingX,
        home: expectedHeadingX,
      });
    }

    // Bin with both sections shown: headings stand flush with the rows' leading icons (0 px offset).
    const binStubId = String((await p.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/bin")) {
            const mode = sessionStorage.getItem("shared-bin");
            if (mode === "fail") {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            if (mode === "refused") {
              return new Response(JSON.stringify({ error: "auth.denied" }), { status: 403, headers: { "content-type": "application/json" } });
            }
            if (mode === "hold") {
              return new Promise(resolve => {
                window.__releaseSharedBin = () => resolve(new Response(JSON.stringify({
                  entries: [{
                    id: "shared-bin-align",
                    owner_id: null,
                    was_owner: null,
                    by: null,
                    from_parent: null,
                    name: "SharedAlign.txt",
                    root_id: "SharedAlignRoot",
                    root_type: "atom.file.text",
                    deleted_at: new Date(Date.now() - 86_400_000).toISOString(),
                    expires_at: new Date(Date.now() + 29 * 86_400_000).toISOString(),
                    atoms: 1,
                    bytes: 10,
                    share_count: 0,
                  }],
                  next: null,
                  usage: { entries: 1, bytes: 10, max_entries: 1000, max_bytes: 1000000 },
                }), { status: 200, headers: { "content-type": "application/json" } }));
              });
            }
            return new Response(JSON.stringify({
              entries: [{
                id: "shared-bin-align",
                owner_id: null,
                was_owner: null,
                by: null,
                from_parent: null,
                name: "SharedAlign.txt",
                root_id: "SharedAlignRoot",
                root_type: "atom.file.text",
                deleted_at: new Date(Date.now() - 86_400_000).toISOString(),
                expires_at: new Date(Date.now() + 29 * 86_400_000).toISOString(),
                atoms: 1,
                bytes: 10,
                share_count: 0,
              }],
              next: null,
              usage: { entries: 1, bytes: 10, max_entries: 1000, max_bytes: 1000000 },
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("/api/v1/me/bin") && sessionStorage.getItem("own-bin") === "fail") {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("/api/v1/me/bin") && sessionStorage.getItem("own-bin") === "empty") {
            return new Response(JSON.stringify({ entries: [], next: null, usage: { entries: 0, bytes: 0, max_entries: 1000, max_bytes: 1000000 } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return orig(input, init);
        };
      })()`,
    })).identifier);
    try {
      for (const [w, h, mobile] of [[1280, 800, false], [390, 844, true]] as const) {
        await resize(p, { width: w, height: h, mobile }, shellReady(h));
        await p.go(`${origin}/atoms/bin`);
        expect(await p.until(`document.querySelector("#atoms-bin-me") !== null && document.querySelector("#atoms-bin-admin") !== null && document.querySelector(".atoms-bin-row .atom-kind-icon") !== null`)).toBe(true);
        await nextFrames(p, 2);
        if (w === 1280) {
          // Bin breadcrumbs stay whole at 1280, whole at 1000, and whole again after widening back to 1280.
          const readCrumbs = () => p.evaluate<{ text: string; hasMore: boolean; titleW: number; hostW: number }>(`(() => {
            const c = document.querySelector(".top-bar.lead .crumbs");
            const t = document.querySelector(".top-bar.lead .top-bar-title");
            const h = document.querySelector(".top-bar.lead .crumbs-host");
            return {
              text: c?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
              hasMore: c?.querySelector(".crumb-more") !== null,
              titleW: Math.round(t?.getBoundingClientRect().width ?? 0),
              hostW: Math.round(h?.getBoundingClientRect().width ?? 0),
            };
          })()`);
          const c1280 = await readCrumbs();
          expect(c1280.hasMore).toBe(false);
          expect(c1280.text).toContain("Atoms");
          expect(c1280.text).toContain("Bin");
          expect(c1280.hostW).toBeGreaterThan(200);
          await resize(p, { width: 1000, height: 800, mobile: false }, `innerWidth === 1000`);
          await nextFrames(p, 3);
          const c1000 = await readCrumbs();
          expect(c1000.hasMore).toBe(false);
          expect(c1000.text).toContain("Atoms");
          expect(c1000.text).toContain("Bin");
          await resize(p, { width: 1280, height: 800, mobile: false }, `innerWidth === 1280`);
          await nextFrames(p, 3);
          const cBack = await readCrumbs();
          expect(cBack.hasMore).toBe(false);
          expect(cBack.text).toContain("Atoms");
          expect(cBack.text).toContain("Bin");
          // Individual crumb focus ring stays narrower than the crumbs container (not full bar width).
          const crumbRing = await p.evaluate<{ crumbW: number; hostW: number }>(`(() => {
            const b = document.querySelector(".top-bar.lead .crumbs button.crumb");
            const h = document.querySelector(".top-bar.lead .crumbs-host");
            return { crumbW: Math.round(b?.getBoundingClientRect().width ?? 0), hostW: Math.round(h?.getBoundingClientRect().width ?? 0) };
          })()`);
          expect(crumbRing.crumbW).toBeGreaterThan(0);
          expect(crumbRing.crumbW).toBeLessThan(crumbRing.hostW - 100);
        }
        const binAlign = await p.evaluate<{ meHeadingX: number; sharedHeadingX: number; rowIconX: number; paneLeft: number }>(`(() => {
          const pane = document.querySelector(".atoms-bin-pane");
          const paneLeft = pane.getBoundingClientRect().left;
          const textX = sel => {
            const el = document.querySelector(sel);
            return Math.round(el.getBoundingClientRect().left + (parseFloat(getComputedStyle(el).paddingLeft) || 0) - paneLeft);
          };
          return {
            meHeadingX: textX("#atoms-bin-me"),
            sharedHeadingX: textX("#atoms-bin-admin"),
            rowIconX: Math.round(document.querySelector(".atoms-bin-row .atom-kind-icon").getBoundingClientRect().left - paneLeft),
            paneLeft: Math.round(paneLeft),
          };
        })()`);
        expect({ me: binAlign.meHeadingX, shared: binAlign.sharedHeadingX }, `bin headings flush at ${w}`).toEqual({
          me: binAlign.rowIconX,
          shared: binAlign.rowIconX,
        });

        // UX15: one's own Bin with nothing in it beside the shared one is one line under its heading, not an empty view.
        await p.evaluate(`sessionStorage.setItem("own-bin", "empty")`);
        try {
          await p.go(`${origin}/atoms/bin`);
          expect(await p.until(`document.querySelector(".atoms-bin-section .empty") !== null && document.querySelector(".atoms-bin-row") !== null`)).toBe(true);
          expect(
            await p.evaluate(`(() => {
              const pane = document.querySelector(".atoms-bin-pane").getBoundingClientRect().left;
              const line = document.querySelector(".atoms-bin-section .empty");
              return {
                views: document.querySelectorAll(".empty-view").length,
                says: line.textContent,
                x: Math.round(line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingLeft) - pane),
                near: line.getBoundingClientRect().height < 64,
              };
            })()`),
          ).toEqual({ views: 0, says: "Your Bin is empty.", x: binAlign.rowIconX, near: true });
        } finally {
          await p.evaluate(`sessionStorage.removeItem("own-bin")`);
        }

        // 1f: empty own Bin while shared Bin failed shows the single line, not a tall empty view;
        // pressing Try again keeps the shared section with Waiting, keeps own line steady, and keeps focus off body.
        if (w === 1280) {
          await p.evaluate(`sessionStorage.setItem("own-bin", "empty"); sessionStorage.setItem("shared-bin", "fail");`);
          try {
            await p.go(`${origin}/atoms/bin`);
            expect(await p.until(`document.querySelector(".atoms-bin-section .empty") !== null && document.querySelector(".banner.failure") !== null`)).toBe(true);
            expect(await p.evaluate<number>(`document.querySelectorAll(".empty-view").length`)).toBe(0);
            expect(await p.evaluate<string>(`document.querySelector(".atoms-bin-section .empty").textContent`)).toBe("Your Bin is empty.");
            const ownRectBefore = await p.evaluate<{ top: number; height: number }>(`(() => { const r = document.querySelector('[data-bin-section="me"] .empty').getBoundingClientRect(); return { top: Math.round(r.top), height: Math.round(r.height) }; })()`);
            await p.evaluate(`sessionStorage.setItem("shared-bin", "hold"); window.__releaseSharedBin = null;`);
            expect(await clickWhen(p, `document.querySelector('[data-bin-section="admin"] .banner.failure button')`, { focus: true })).toBe(true);
            expect(await p.until(`typeof window.__releaseSharedBin === "function"`)).toBe(true);
            const during = await p.evaluate<{ hasShared: boolean; hasWaiting: boolean; emptyViews: number; top: number; height: number; focusOnBody: boolean; focusInShared: boolean }>(`(() => {
              const sec = document.querySelector('[data-bin-section="admin"]');
              const r = document.querySelector('[data-bin-section="me"] .empty')?.getBoundingClientRect();
              const a = document.activeElement;
              return {
                hasShared: sec !== null,
                hasWaiting: sec?.querySelector(".waiting") !== null,
                emptyViews: document.querySelectorAll(".empty-view").length,
                top: r ? Math.round(r.top) : -1,
                height: r ? Math.round(r.height) : -1,
                focusOnBody: a === document.body || a === document.documentElement || a === null,
                focusInShared: sec !== null && sec.contains(a),
              };
            })()`);
            expect(during).toEqual({
              hasShared: true,
              hasWaiting: true,
              emptyViews: 0,
              top: ownRectBefore.top,
              height: ownRectBefore.height,
              focusOnBody: false,
              focusInShared: true,
            });
            await p.evaluate(`window.__releaseSharedBin?.()`);
            expect(await p.until(`document.querySelector('[data-bin-section="admin"] .atoms-bin-row') !== null`)).toBe(true);
            expect(await p.evaluate<number>(`document.querySelectorAll(".empty-view").length`)).toBe(0);
            expect(await p.evaluate<number>(`Math.round(document.querySelector('[data-bin-section="me"] .empty').getBoundingClientRect().top)`), "one's own line stands still once the shared part is there").toBe(ownRectBefore.top);

            // The shared part goes away on Try again (no longer allowed): the focus goes to the title, not to the page.
            await p.evaluate(`sessionStorage.setItem("shared-bin", "fail")`);
            await p.go(`${origin}/atoms/bin`);
            expect(await p.until(`document.querySelector('[data-bin-section="admin"] .banner.failure button') !== null`)).toBe(true);
            await p.evaluate(`sessionStorage.setItem("shared-bin", "refused")`);
            expect(await clickWhen(p, `document.querySelector('[data-bin-section="admin"] .banner.failure button')`, { focus: true })).toBe(true);
            await expectFocus(p, `document.querySelector('[data-bin-section="admin"]') === null && document.activeElement?.closest(".top-bar-title") !== null`, { label: "the title, once the shared part is gone" });

            // One's own Bin alone, as most people have it: a second failure puts focus back on Try again;
            // a succeeding Try again keeps focus in the part.
            await p.evaluate(`sessionStorage.setItem("own-bin", "fail")`);
            await p.go(`${origin}/atoms/bin`);
            expect(await p.until(`document.querySelector('[data-bin-section="me"] .banner.failure button') !== null`)).toBe(true);
            await p.evaluate(`sessionStorage.setItem("own-bin", "fail")`);
            expect(await clickWhen(p, `document.querySelector('[data-bin-section="me"] .banner.failure button')`, { focus: true })).toBe(true);
            await expectFocus(p, `document.activeElement === document.querySelector('[data-bin-section="me"] .banner.failure button')`, { label: "Try again after a second failure" });
            await p.evaluate(`sessionStorage.setItem("own-bin", "empty")`);
            expect(await clickWhen(p, `document.querySelector('[data-bin-section="me"] .banner.failure button')`, { focus: true })).toBe(true);
            await expectFocus(p, `document.querySelector(".empty-view") !== null && document.activeElement?.closest('[data-bin-section="me"]') != null`, { label: "one's own part after Try again" });

            // The shared part comes after the page is drawn (1 s): nothing said twice, nothing moved.
            await p.evaluate(`sessionStorage.setItem("shared-bin", "hold"); window.__releaseSharedBin = null;`);
            await p.go(`${origin}/atoms/bin`);
            expect(await p.until(`document.querySelector(".empty-view") !== null && typeof window.__releaseSharedBin === "function"`)).toBe(true);
            const emptyTop = `Math.round(document.querySelector(".empty-view").getBoundingClientRect().top)`;
            const topBefore = await p.evaluate<number>(emptyTop);
            await p.evaluate(`window.__releaseSharedBin()`);
            expect(await p.until(`document.querySelector('[data-bin-section="admin"] .atoms-bin-row') !== null`)).toBe(true);
            expect(
              await p.evaluate(`({ top: ${emptyTop}, said: document.querySelector(".atoms-bin-pane").textContent.split("stays here for 30 days").length - 1 })`),
              "a late shared part",
            ).toEqual({ top: topBefore, said: 1 });
          } finally {
            await p.evaluate(`sessionStorage.removeItem("own-bin"); sessionStorage.removeItem("shared-bin");`);
          }
        }
      }
    } finally {
      await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: binStubId });
    }
  }, 60_000);

  test("slow-line: phone root omits Bin in More while loading, and phone agent has one TopBar, one h1 on failure, and Escape steps back", async () => {
    const p = page!;
    await p.go(`${origin}/`);
    await resize(p, { width: 390, height: 844, mobile: true }, shellReady(844));
    expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

    // 1d: Phone root omits Bin in More while its rows are still loading.
    const tSpace4 = await p.evaluate<number>(`(() => { const el = document.createElement("div"); el.style.width = "var(--space-4)"; document.body.append(el); const v = Math.round(el.getBoundingClientRect().width); el.remove(); return v; })()`);
    // All five phone tabs stand at the leading edge (--space-4) in one shared TopBar.
    for (const tabPath of ["/", "/waiting", "/atoms", "/sites", "/you"]) {
      await p.go(`${origin}${tabPath}`);
      expect(await p.until(`document.querySelector(".top-bar.lead.place .top-bar-title") !== null`)).toBe(true);
      await nextFrames(p, 2);
      const x = await p.evaluate<number>(`Math.round(document.querySelector(".top-bar.lead.place .top-bar-title").getBoundingClientRect().left)`);
      expect(Math.abs(x - tSpace4), `phone tab ${tabPath} title left ${x} vs ${tSpace4}`).toBeLessThanOrEqual(1);
    }

    const rootHoldId = String((await p.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.__releaseRoot = null;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/atoms/${adaDir}/children")) {
            return new Promise(resolve => { window.__releaseRoot = () => resolve(orig(input, init)); });
          }
          return orig(input, init);
        };
      })()`,
    })).identifier);
    try {
      await p.go(`${origin}/atoms/${adaDir}`);
      expect(await p.until(`typeof window.__releaseRoot === "function" && document.querySelector('button[aria-label="More"]') !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
      expect(await p.until(`document.querySelector("dialog.atom-phone-sheet[open]") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`[...document.querySelectorAll("dialog.atom-phone-sheet[open] .atom-menu-label")].some(el => el.textContent?.trim() === "Bin")`)).toBe(false);
      await p.evaluate(`window.__releaseRoot?.()`);
      expect(await p.until(`document.querySelector(".atoms-phone-list .phone-atom-row") !== null`)).toBe(true);
    } finally {
      await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: rootHoldId });
    }

    // 1e, 1g, 1h: phone agent keeps one TopBar while held, one h1 when failed, and Escape pops history instead of pushing.
    const agentHoldId = String((await p.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.__releaseAgent = null;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const mode = sessionStorage.getItem("agent-mode") ?? "hold";
          if (url.includes("/api/v1/activity/agents/${adaAgentId}")) {
            if (mode === "hold") {
              return new Promise(resolve => { window.__releaseAgent = () => resolve(orig(input, init)); });
            }
            if (mode === "fail") {
              return Promise.resolve(new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } }));
            }
          }
          return orig(input, init);
        };
      })()`,
    })).identifier);
    try {
      await p.evaluate(`sessionStorage.setItem("agent-mode", "hold")`);
      await p.go(`${origin}/activity/agents/${adaAgentId}`);
      expect(await p.until(`typeof window.__releaseAgent === "function"`)).toBe(true);
      await nextFrames(p, 2);
      expect(await p.evaluate<number>(`document.querySelectorAll(".top-bar").length`)).toBe(1);
      expect(await p.evaluate<number>(`document.querySelectorAll("h1").length`)).toBe(1);
      // The heading that stands while the answer is awaited is the one that stays: a reader's place in it is not lost.
      await p.evaluate(`(window.__waitingHead = document.querySelector("h1")).focus()`);
      await p.evaluate(`window.__releaseAgent?.()`);
      expect(await p.until(`document.querySelector(".ld-detail-title")?.textContent?.includes("Helper") === true && document.querySelector("#activity-agent-changes") !== null`)).toBe(true);
      await expectFocus(p, `document.activeElement === window.__waitingHead && window.__waitingHead.isConnected`, { label: "The agent's heading keeps the focus when the answer comes" });
      expect(await p.evaluate<number>(`document.querySelectorAll("h1").length`)).toBe(1);

      await p.evaluate(`sessionStorage.setItem("agent-mode", "fail")`);
      await p.go(`${origin}/activity/agents/${adaAgentId}`);
      expect(await p.until(`document.querySelector(".activity-detail .banner.failure") !== null`)).toBe(true);
      expect(await p.evaluate<number>(`document.querySelectorAll("h1").length`)).toBe(1);

      // Both lazy script and agent answer failing: still strictly one h1 on the phone agent page.
      const actChunkSrc = await p.evaluate<string>(
        `performance.getEntriesByType("resource").map(e => e.name).find(n => /activity-agents/i.test(n)) ?? ""`,
      );
      await p.send("Network.setBlockedURLs", { urls: actChunkSrc ? [actChunkSrc] : ["*activity-agents*"] });
      try {
        await p.go(`${origin}/activity/agents/${adaAgentId}`);
        expect(await p.until(`document.querySelector(".top-bar") !== null && document.querySelector(".activity-view .banner.failure") !== null`)).toBe(true);
        expect(await p.evaluate<number>(`document.querySelectorAll("h1").length`)).toBe(1);
      } finally {
        await p.send("Network.setBlockedURLs", { urls: [] });
      }

      await p.evaluate(`sessionStorage.setItem("agent-mode", "ok")`);
      await p.go(`${origin}/activity/agents`);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="agent:${adaAgentId}"]')`)).toBe(true);
      expect(await p.until(`location.pathname === "/activity/agents/${adaAgentId}" && document.querySelector(".ld-detail-title") !== null`)).toBe(true);
      await nextFrames(p, 2);
      const posBefore = await p.evaluate<number>(`history.state?.pos ?? -1`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      expect(await p.until(`location.pathname === "/activity/agents"`)).toBe(true);
      const posAfter = await p.evaluate<number>(`history.state?.pos ?? -1`);
      expect(posAfter).toBe(posBefore - 1);
    } finally {
      await p.evaluate(`sessionStorage.removeItem("agent-mode")`);
      await p.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: agentHoldId });
    }
  }, 60_000);

  test("MK7: Bin waits at most 1 s for both lists, draws what arrived, and keeps the top shape fixed", async () => {
    const p = page!;
    await resize(p, { width: 1280, height: 800, mobile: false }, shellReady(800));
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);

    const sharedPayload = JSON.stringify({
      entries: [{
        id: "shared-bin-late",
        owner_id: null,
        was_owner: null,
        by: null,
        from_parent: null,
        name: "LateShared.txt",
        root_id: "LateSharedRoot",
        root_type: "atom.file.text",
        deleted_at: new Date(Date.now() - 86_400_000).toISOString(),
        expires_at: new Date(Date.now() + 29 * 86_400_000).toISOString(),
        atoms: 1,
        bytes: 10,
        share_count: 0,
      }],
      next: null,
      usage: { entries: 1, bytes: 10, max_entries: 1000, max_bytes: 1000000 },
    });

    const openBinViaFind = async () => {
      await p.evaluate(`document.querySelector(".side-search").click()`);
      expect(await p.until(`document.querySelector(".find-box") !== null`)).toBe(true);
      await p.evaluate(`[...document.querySelectorAll('#find-listbox [role="option"]')].find(o => o.querySelector(".row-title")?.textContent?.trim() === "Bin").click()`);
      expect(await p.until(`location.pathname === "/atoms/bin"`)).toBe(true);
    };

    // 1) Hold /api/v1/bin while /api/v1/me/bin answers -> waits until 1 s timer runs out, draws own Bin with Empty Bin,
    //    then releasing /api/v1/bin only appends "From shared places" below without moving Empty Bin.
    await p.evaluate(`(() => {
      const orig = window.fetch.bind(window);
      window.__binHold = { orig, meDone: false, releaseShared: null };
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/v1/bin")) {
          return new Promise(resolve => {
            window.__binHold.releaseShared = () => resolve(new Response(${JSON.stringify(sharedPayload)}, { status: 200, headers: { "content-type": "application/json" } }));
          });
        }
        if (url.endsWith("/api/v1/me/bin")) {
          return orig(input, init).then(res => { window.__binHold.meDone = true; return res; });
        }
        return orig(input, init);
      };
    })()`);
    const t1 = await holdTimers(p, 1000);
    try {
      await openBinViaFind();
      expect(await p.until(`window.__binHold?.meDone === true && typeof window.__binHold?.releaseShared === "function"`)).toBe(true);
      await nextFrames(p, 2);
      expect(await p.evaluate<number>(`document.querySelectorAll(".atoms-bin-row").length`)).toBe(0);
      expect(await t1.waiting()).toBeGreaterThanOrEqual(1);
      await t1.runOut();
      expect(await p.until(`document.querySelector(".atoms-bin-note-row button") !== null && document.querySelectorAll(".atoms-bin-row").length === 1`)).toBe(true);
      const beforeRect = await p.evaluate<{ top: number; left: number; hasMeHeading: boolean }>(`(() => {
        const r = document.querySelector(".atoms-bin-note-row button").getBoundingClientRect();
        return { top: Math.round(r.top), left: Math.round(r.left), hasMeHeading: document.querySelector("#atoms-bin-me") !== null };
      })()`);
      expect(beforeRect.hasMeHeading).toBe(false);
      await p.evaluate(`window.__binHold.releaseShared()`);
      expect(await p.until(`document.querySelector("#atoms-bin-admin") !== null && document.querySelectorAll(".atoms-bin-row").length === 2`)).toBe(true);
      const afterRect = await p.evaluate<{ top: number; left: number; hasMeHeading: boolean }>(`(() => {
        const r = document.querySelector(".atoms-bin-note-row button").getBoundingClientRect();
        return { top: Math.round(r.top), left: Math.round(r.left), hasMeHeading: document.querySelector("#atoms-bin-me") !== null };
      })()`);
      expect(afterRect).toEqual(beforeRect);
    } finally {
      await t1.release();
      await p.evaluate(`if (window.__binHold) { window.fetch = window.__binHold.orig; delete window.__binHold; }`);
    }

    // 2) Hold /api/v1/me/bin while /api/v1/bin answers with a shared item -> waits until 1 s timer runs out,
    //    draws shared Bin immediately while "Your Bin" shows Waiting, then releasing /api/v1/me/bin fills "Your Bin".
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
    await p.evaluate(`(() => {
      const orig = window.fetch.bind(window);
      window.__binHold = { orig, sharedDone: false, releaseMe: null };
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/v1/me/bin")) {
          return new Promise(resolve => { window.__binHold.releaseMe = () => resolve(orig(input, init)); });
        }
        if (url.endsWith("/api/v1/bin")) {
          window.__binHold.sharedDone = true;
          return Promise.resolve(new Response(${JSON.stringify(sharedPayload)}, { status: 200, headers: { "content-type": "application/json" } }));
        }
        return orig(input, init);
      };
    })()`);
    const t2 = await holdTimers(p, 1000);
    try {
      await openBinViaFind();
      expect(await p.until(`window.__binHold?.sharedDone === true && typeof window.__binHold?.releaseMe === "function"`)).toBe(true);
      await nextFrames(p, 2);
      expect(await p.evaluate<number>(`document.querySelectorAll(".atoms-bin-row").length`)).toBe(0);
      expect(await t2.waiting()).toBeGreaterThanOrEqual(1);
      await t2.runOut();
      expect(await p.until(`document.querySelector("#atoms-bin-admin") !== null && document.querySelector("#atoms-bin-me") !== null && document.querySelectorAll(".atoms-bin-row").length === 1`)).toBe(true);
      await p.evaluate(`window.__binHold.releaseMe()`);
      expect(await p.until(`document.querySelectorAll(".atoms-bin-row").length === 2`)).toBe(true);
    } finally {
      await t2.release();
      await p.evaluate(`if (window.__binHold) { window.fetch = window.__binHold.orig; delete window.__binHold; }`);
    }
  }, 60_000);

  test("UX21: You keeps TopBar without Sign out on a fast load, shows Sign out when hanging > 1 s or classifying hangs, and keeps it through Try again", async () => {
    let mode: "hold" | "fail" | "pass" = "pass";
    let holdClassify = false;
    let releaseHold: (() => void) | null = null;
    // More than one question about the person may be on its way: each held answer is kept and let go.
    const heldClassify: Array<() => void> = [];
    const releaseClassify = () => heldClassify.splice(0).forEach(go => go());
    let held = false;
    let classifyHeld = false;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        if (holdClassify && u.pathname === "/api/v1/me") {
          classifyHeld = true;
          await new Promise<void>(r => heldClassify.push(r));
        }
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom.port}`);
        if (headers.has("origin")) headers.set("origin", origin);
        const res = await fetch(`http://127.0.0.1:${atom.port}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (!u.pathname.endsWith(".js") || mode === "pass") return res;
        const body = await res.text();
        if (body.includes("you-sign-out") && !body.includes("you-sign-out-fallback")) {
          if (mode === "hold") {
            held = true;
            await new Promise<void>(r => { releaseHold = r; });
          } else {
            return new Response("chunk unavailable", { status: 500, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
          }
        }
        const next = new Headers(res.headers);
        next.set("cache-control", "no-store");
        next.delete("etag");
        next.delete("content-encoding");
        next.delete("content-length");
        return new Response(body, { status: res.status, headers: next });
      },
    });
    const proxyOrigin = `http://localhost:${proxy.port}`;
    const p2 = await openChrome(chrome!);
    try {
      await p2.send("Network.enable");
      await p2.send("Network.setCacheDisabled", { cacheDisabled: true });
      await resize(p2, { width: 1280, height: 800, mobile: false }, shellReady(800));
      await signIn(p2, proxyOrigin);

      // 1) Hold the 1,000 ms slow timer: no Sign out initially, TopBar stands in place; firing timer shows Sign out while chunk is still held.
      const timers = await holdTimers(p2, 1000);
      mode = "hold";
      expect(await clickWhen(p2, `document.querySelector(".side-you")`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !held; ) {
        // timer-wait: wait for proxy to hold the lazy You JS chunk
        await Bun.sleep(15);
      }
      expect(held).toBe(true);
      await nextFrames(p2, 2);
      const loadingState = await p2.evaluate<{ title: string | null; barTop: number; titleLeft: number; signOutCount: number }>(`(() => {
        const bar = document.querySelector(".main .top-bar");
        const titleEl = bar?.querySelector(".top-bar-title");
        return {
          title: titleEl?.textContent?.trim() ?? null,
          barTop: Math.round(bar?.getBoundingClientRect().top ?? -1),
          titleLeft: Math.round(titleEl?.getBoundingClientRect().left ?? -1),
          signOutCount: document.querySelectorAll(".you-sign-out-fallback button").length,
        };
      })()`);
      expect(loadingState).toMatchObject({ title: "You", barTop: 0, signOutCount: 0 });
      expect(await timers.waiting()).toBeGreaterThanOrEqual(1);
      await timers.runOut();
      expect(await p2.until(`document.querySelectorAll(".you-sign-out-fallback button").length === 1`)).toBe(true);
      const fallbackEdge = await p2.evaluate<{ btnLeft: number; space2: number }>(`(() => {
        const probe = document.createElement("div");
        probe.style.width = "var(--space-2)";
        probe.style.position = "absolute";
        document.body.append(probe);
        const space2 = Math.round(probe.getBoundingClientRect().width);
        probe.remove();
        const sideRight = Math.round(document.querySelector(".side-bar").getBoundingClientRect().right);
        return { btnLeft: Math.round(document.querySelector(".you-sign-out-fallback button").getBoundingClientRect().left - sideRight), space2 };
      })()`);
      expect(fallbackEdge.btnLeft).toBe(fallbackEdge.space2);
      await timers.release();

      (releaseHold as (() => void) | null)?.();
      releaseHold = null;
      expect(await p2.until(`document.querySelectorAll(".you-sign-out button").length === 1`)).toBe(true);
      await nextFrames(p2, 2);
      const loadedState = await p2.evaluate<{ title: string | null; barTop: number; titleLeft: number }>(`(() => {
        const bar = document.querySelector(".main .top-bar");
        const titleEl = bar?.querySelector(".top-bar-title");
        return {
          title: titleEl?.textContent?.trim() ?? null,
          barTop: Math.round(bar?.getBoundingClientRect().top ?? -1),
          titleLeft: Math.round(titleEl?.getBoundingClientRect().left ?? -1),
        };
      })()`);
      expect({ title: loadingState.title, barTop: loadingState.barTop, titleLeft: loadingState.titleLeft }).toEqual(loadedState);

      // 2) Fast failure while classifyChunkFailure's /api/v1/me hangs -> Sign out appears immediately; stays through Try again.
      mode = "fail";
      await p2.go(`${proxyOrigin}/`);
      expect(await p2.until(`document.querySelector(".side-you") !== null`)).toBe(true);
      holdClassify = true;
      expect(await clickWhen(p2, `document.querySelector(".side-you")`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !classifyHeld; ) {
        // timer-wait: wait for proxy to hold classifyChunkFailure's /api/v1/me call
        await Bun.sleep(15);
      }
      expect(classifyHeld).toBe(true);
      expect(await p2.until(`document.querySelectorAll(".you-sign-out-fallback button").length === 1`)).toBe(true);

      holdClassify = false;
      releaseClassify();
      expect(await p2.until(`document.querySelector(".banner.failure") !== null && document.querySelector(".you-sign-out-fallback button") !== null`)).toBe(true);

      mode = "hold";
      held = false;
      expect(await clickWhen(p2, `[...document.querySelectorAll(".banner.failure button")].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !held; ) {
        // timer-wait: wait for proxy to hold retry fetch of lazy You JS chunk
        await Bun.sleep(15);
      }
      expect(held).toBe(true);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<number>(`document.querySelectorAll(".you-sign-out-fallback button").length`)).toBe(1);
    } finally {
      (releaseHold as (() => void) | null)?.();
      holdClassify = false;
      releaseClassify();
      await p2.close();
      proxy.stop(true);
    }
  }, 60_000);
});

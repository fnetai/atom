// UX1, UX4, UX5, UX7, UX20, UX23, SH22: end-to-end Chrome tests for shared `ListSplit`
// (`localStorage["atom.panes"].list`) across You, Settings, Sites, Waiting, Activity (Runs,
// Triggers, Agents), and Vault, plus late Activity chunk framing on phones.
// Every drag uses real mouse input via `dragSplitHandle` from `src/server/testing/panes.ts`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { archive } from "./registry/files/testing";
import { chance, runsOf, SOURCE } from "./runs/places";
import { docOf as runDocOf } from "./runs/said";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  expectFocus,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  shellReady,
  showPasswordSignIn,
  typeInPage,
  type Page,
} from "./testing/chrome";
import { dragSplitHandle, handlePoint } from "./testing/panes";
import { testSettings } from "./testing/settings";
import { triggersOf } from "./triggers/places";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX23: CI has no Chrome to check resizable list-detail splits with");

const lines: string[] = [];
const log = { info: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's list split password" };

let atom: Started | undefined;
let page: Page | undefined;
let origin = "";
let adminCookie = "";
let adminGuard = "";
let adminId = "";
let askRunId = "";
let triggerId = "";
let agentId = "";

async function adminAsk(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const raw = body instanceof Uint8Array;
  const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
    method,
    headers: {
      host: `localhost:${atom!.port}`,
      origin,
      cookie: adminCookie,
      "x-atom-guard": adminGuard,
      ...(body !== undefined && !raw ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, body: data };
}

/** Resizes the fine-pointer browser without ever enabling touch emulation (Linux keeps fine pointer). */
async function setDesktop(p: Page, width: number, height = 800): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  });
  await resize(p, { width, height, mobile: false }, shellReady(height));
}

async function dispatchKey(p: Page, key: string, code: string, keyCode: number): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
}

async function dragListHandle(
  p: Page,
  deltaX: number,
  opts: { mode?: "up" | "escape"; steps?: number } = {},
): Promise<void> {
  await dragSplitHandle(p, '.split-handle[data-split-name="list"]', deltaX, opts);
}

async function doubleClickHandle(p: Page): Promise<void> {
  const hp = await handlePoint(p, '.split-handle[data-split-name="list"]');
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", clickCount: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp.x, y: hp.y, button: "left", clickCount: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", clickCount: 2 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp.x, y: hp.y, button: "left", clickCount: 2 });
}

async function measureMaxLines(
  p: Page,
  paneSel: string,
  nameSel: string,
): Promise<{ maxLines: number; overflowCount: number; paneW: number; minW: number; maxW: number; longestText: string }> {
  return await p.evaluate(`(() => {
    const pane = document.querySelector(${JSON.stringify(paneSel)});
    const h = document.querySelector('.split-handle[data-split-name="list"]');
    let maxLines = 0;
    let overflowCount = 0;
    let longestText = "";
    for (const el of pane.querySelectorAll(${JSON.stringify(nameSel)})) {
      const t = el.textContent?.trim() ?? "";
      if (!t) continue;
      if (t.length > longestText.length) longestText = t;
      if (el.scrollWidth > el.clientWidth + 1) overflowCount++;
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = new Set();
      for (const r of range.getClientRects()) {
        if (r.width > 0.5 && r.height > 0.5) tops.add(Math.round(r.top / 4));
      }
      if (tops.size > maxLines) maxLines = tops.size;
    }
    return {
      maxLines,
      overflowCount,
      paneW: Math.round(pane.getBoundingClientRect().width),
      minW: Number(h.getAttribute("aria-valuemin")),
      maxW: Number(h.getAttribute("aria-valuemax")),
      longestText,
    };
  })()`);
}

async function assertTightFit(
  p: Page,
  paneSel: string,
  nameSel: string,
  maxAllowedLines: number,
  label: string,
): Promise<{ maxLines: number; overflowCount: number; paneW: number; minW: number; maxW: number; longestText: string }> {
  const fit = await measureMaxLines(p, paneSel, nameSel);
  expect(fit.maxLines, `${label} maxLines`).toBeLessThanOrEqual(maxAllowedLines);
  expect(fit.overflowCount, `${label} overflowCount`).toBe(0);
  expect(fit.paneW, `${label} paneW < maxW`).toBeLessThan(fit.maxW);
  if (fit.paneW > fit.minW + 32) {
    await p.evaluate(`document.querySelector('.split-handle[data-split-name="list"]').focus()`);
    let narrower = fit;
    for (let step = 1; step <= 2; step++) {
      const prevW = narrower.paneW;
      await dispatchKey(p, "ArrowLeft", "ArrowLeft", 37);
      expect(await p.until(`Math.round(document.querySelector(${JSON.stringify(paneSel)}).getBoundingClientRect().width) !== ${prevW}`)).toBe(true);
      await nextFrames(p, 2);
      narrower = await measureMaxLines(p, paneSel, nameSel);
      if (narrower.maxLines > maxAllowedLines || narrower.overflowCount > 0) break;
    }
    expect(
      narrower.maxLines > maxAllowedLines || narrower.overflowCount > 0,
      `${label} narrower=${narrower.paneW}px (fit=${fit.paneW}px) should wrap or clip (lines=${narrower.maxLines}, overflow=${narrower.overflowCount})`,
    ).toBe(true);
    // Restore fitted width.
    const stepsTaken = Math.max(1, Math.round((fit.paneW - narrower.paneW) / 16));
    for (let i = 0; i < stepsTaken; i++) {
      await dispatchKey(p, "ArrowRight", "ArrowRight", 39);
    }
    await nextFrames(p, 2);
  }
  return fit;
}

async function signInPage(p: Page): Promise<void> {
  await p.go(`${origin}/`);
  expect(await p.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
  if (!(await p.evaluate<boolean>(`!!document.querySelector(".home-title")`))) {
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
}

async function goAndWait(p: Page, path: string, selector: string): Promise<void> {
  await p.go(`${origin}${path}`);
  expect(
    await p.until(
      `document.querySelector(${JSON.stringify(selector)}) !== null && !document.querySelector(".focus-sheet > .waiting") && !document.querySelector(${JSON.stringify(`${selector} .waiting`)})`,
    ),
    `waiting for ${selector} on ${path}`,
  ).toBe(true);
  await nextFrames(p, 2);
}

/**
 * On every page loaded from now on, the live connection stays "connecting" and never opens. This suite counts every request
 * of the page, and it loads more than the 30 pages a minute one person may connect from (LV10): a refused connection makes the
 * page ask who is signed in, at a moment of its own (LV8). What the page hears live is proved in `shell-live.test.ts`.
 */
async function withoutLiveNews(p: Page): Promise<void> {
  await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.WebSocket = class extends EventTarget { readyState = 0; send() {} close() {} };`,
  });
}

/**
 * Waits until every read a view makes by itself has ended, so that what is counted afterwards is only what the test's own
 * act sends. `since` leaves out the reads before it.
 */
async function ownReadsEnded(p: Page, paths: readonly string[], since = 0): Promise<void> {
  expect(
    await p.until(
      `(() => { const ended = performance.getEntriesByType("resource").slice(${JSON.stringify(since)}).map(e => new URL(e.name).pathname); return ${JSON.stringify(paths)}.every(path => ended.includes(path)); })()`,
    ),
    `reads ended: ${paths.join(", ")}`,
  ).toBe(true);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  origin = `http://localhost:${atom.port}`;
  const code = lines.findLast(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
  const setup = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code, ...ADMIN }),
  });
  expect(setup.status).toBe(201);
  adminCookie = setup.headers.getSetCookie().map(l => l.split(";")[0]!).join("; ");
  adminGuard = ((await setup.json()) as { guard: string }).guard;
  const k = atom.kernel;
  adminId = (await adminAsk("GET", "/api/v1/me")).body.user.id as string;

  // Sites: one short host and one long host for single-line auto-fit verification.
  const gw = (await k.byUrn("gateway"))!.id;
  await k.create({ parent_id: gw, doc: { name: "alpha.localhost", type: "gateway.host", serves: { redirect: { to: "/ok", status: 302 } } } });
  await k.create({
    parent_id: gw,
    doc: { name: "very-long-quarterly-planning-site-name.localhost", type: "gateway.host", serves: { redirect: { to: "/ok", status: 302 } } },
  });

  // Publish a minimal real flow package so standsBudgeted accepts the seeded waiting asks.
  const flowSource = `export default class Engine { flow() { return { run: async () => ({ ok: true }) }; } }\n`;
  const sent = archive([
    { path: "package/package.json", content: JSON.stringify({ name: "@test/digest", version: "1.0.0" }) },
    { path: "package/dist/host/esm/index.js", content: flowSource },
  ]);
  expect((await adminAsk("PUT", `/api/v1/registry/@test/digest/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  expect((await adminAsk("PUT", "/api/v1/registry/@test/digest/1.0.0", { kind: "fnet.flow", files: { build: sent.digest } })).status).toBe(201);
  expect(
    (
      await adminAsk("PUT", "/api/v1/registry/@test/digest/1.0.0/runs", {
        runs: true,
        file: "package/dist/host/esm/index.js",
        flows: ["digest"],
        roles: { approver: [`user:${adminId}`] },
        current: ADMIN.password,
      })
    ).status,
  ).toBe(200);
  const entryAtom = (await k.child((await k.child((await k.byUrn("registry"))!.id, "@test"))!.id, "digest"))!;

  // Trigger + waiting flow asks with a text field (visible in both Waiting and Activity › Runs / Triggers).
  const triggersRoot = (await triggersOf(k))!;
  triggerId = (
    await k.create(
      {
        parent_id: triggersRoot.id,
        doc: {
          name: "Morning quarterly digest release readiness checklist trigger",
          type: "trigger",
          on: { every: "day", at: "08:00" },
          runs: { of: "@test/digest", version: "1.0.0", flow: "digest" },
        },
      },
      adminId,
    )
  ).id;
  const runsRoot = (await runsOf(k))!;
  const source = await k.create({ parent_id: runsRoot.id, doc: { name: triggerId, type: SOURCE } }, adminId);
  askRunId = chance();
  const now = Date.now();
  await k.create(
    {
      parent_id: source.id,
      urn: `run/${askRunId}`,
      doc: runDocOf({
        id: askRunId,
        source: triggerId,
        how: "trigger",
        by: adminId,
        entry: entryAtom.id,
        version: "1.0.0",
        digest: sent.digest,
        file: "package/dist/host/esm/index.js",
        flow: "digest",
        scope: "@test",
        params: {},
        began: now - 60_000,
        ends: now + 86_400_000,
        state: "waiting",
        leg: 1,
        again: 0,
        for: ["confirm"],
        until: now + 3_600_000,
        asked_at: now - 60_000,
        ask: {
          of: ["approver"],
          say: "Review quarterly budget summary and release readiness notes for product operations",
          form: {
            type: "object",
            additionalProperties: false,
            required: ["note"],
            properties: {
              note: { type: "string", title: "Decision note", minLength: 3, maxLength: 200 },
            },
          },
        },
      }),
    },
    adminId,
  );
  // Seed enough waiting asks so Waiting's list pane scrolls at 1280x800.
  for (let i = 1; i <= 14; i++) {
    const rid = chance();
    await k.create(
      {
        parent_id: source.id,
        urn: `run/${rid}`,
        doc: runDocOf({
          id: rid,
          source: triggerId,
          how: "trigger",
          by: adminId,
          entry: entryAtom.id,
          version: "1.0.0",
          digest: sent.digest,
          file: "package/dist/host/esm/index.js",
          flow: "digest",
          scope: "@test",
          params: {},
          began: now - (i + 1) * 60_000,
          ends: now + 86_400_000,
          state: "waiting",
          leg: 1,
          again: 0,
          for: ["confirm"],
          until: now + (i + 1) * 3_600_000,
          asked_at: now - (i + 1) * 60_000,
          ask: {
            of: ["approver"],
            say: `Approve note item ${i}`,
            form: {
              type: "object",
              additionalProperties: false,
              properties: { note: { type: "string", title: "Decision note" } },
            },
          },
        }),
      },
      adminId,
    );
  }

  // Agent (for Activity › Agents).
  const agRes = await adminAsk("POST", "/api/v1/me/agents", {
    name: "Desk Helper",
    permissions: ["atom.get", "atom.list"],
    current: ADMIN.password,
  });
  expect(agRes.status).toBe(201);
  agentId = String(agRes.body.id);

  // Vault secrets (including a long name for fit testing).
  expect((await adminAsk("PUT", "/api/v1/vault/service_key", { value: "dummy-list-split-secret-value", description: "Outbound signing key", current: ADMIN.password })).status).toBe(201);
  expect((await adminAsk("PUT", "/api/v1/vault/very_long_outbound_signing_secret_name_for_fit_check", { value: "dummy-long-secret-value", description: "Fit check secret", current: ADMIN.password })).status).toBe(201);

  page = await openChrome(chrome, { finePointer: true });
  await withoutLiveNews(page);
  await signInPage(page);
  await setDesktop(page, 1280, 800);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("shared ListSplit (UX1, UX4, UX7, UX20, UX23)", () => {
  test("UX23: baseline widths without a kept width match main at 700, 820, 1000, 1280, and 1600", async () => {
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    const cases: Array<{ name: string; path: string; sel: string; expected: Record<number, number | null> }> = [
      { name: "you", path: "/you", sel: ".ld-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
      { name: "settings", path: "/settings", sel: ".ld-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
      { name: "sites", path: "/sites", sel: ".sites-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
      { name: "waiting", path: "/waiting", sel: ".waiting-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
      { name: "activity-runs", path: "/activity", sel: ".activity-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
      { name: "activity-triggers", path: "/activity/triggers", sel: ".activity-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
      { name: "activity-agents", path: "/activity/agents", sel: ".activity-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
      { name: "vault", path: "/vault", sel: ".vault-list-pane", expected: { 700: 320, 820: 320, 1000: 400, 1280: 400, 1600: 400 } },
    ];
    for (const vw of [700, 820, 1000, 1280, 1600] as const) {
      await setDesktop(page!, vw, 800);
      for (const c of cases) {
        await page!.go(`${origin}${c.path}`);
        const want = c.expected[vw] ?? null;
        if (want === null) {
          expect(await pWaitForMain(page!), `${c.name} @ ${vw}`).toBe(true);
          expect(await page!.evaluate<boolean>(`document.querySelector(${JSON.stringify(c.sel)}) === null`), `${c.name} @ ${vw} should be stack`).toBe(true);
        } else {
          expect(
            await page!.until(
              `document.querySelector(${JSON.stringify(c.sel)}) !== null && !document.querySelector(".focus-sheet > .waiting") && !document.querySelector(${JSON.stringify(`${c.sel} .waiting`)})`,
            ),
            `${c.name} @ ${vw} split ready`,
          ).toBe(true);
          await nextFrames(page!, 2);
          const got = await page!.evaluate<{ w: number; borderCount: number }>(`(() => {
            const pane = document.querySelector(${JSON.stringify(c.sel)});
            const h = document.querySelector('.split-handle[data-split-name="list"]');
            return {
              w: Math.round(pane.getBoundingClientRect().width),
              borderCount: (getComputedStyle(h).backgroundColor === "rgba(0, 0, 0, 0)" ? 0 : 1) + (parseFloat(getComputedStyle(pane).borderRightWidth) > 0 || parseFloat(getComputedStyle(pane).borderInlineEndWidth) > 0 ? 1 : 0),
            };
          })()`);
          expect(Math.abs(got.w - want), `${c.name} @ ${vw}: got ${got.w}, want ${want}`).toBeLessThanOrEqual(1);
          expect(got.borderCount, `${c.name} @ ${vw} single hairline`).toBe(1);
        }
      }
    }
    // Verify resolveCssLengthPx resolves `100%` against `.split` (not an outer ancestor) at 700 px: max === 320.
    await setDesktop(page!, 700, 800);
    await goAndWait(page!, "/settings", ".ld-list-pane");
    const minMax700 = await page!.evaluate<{ min: number; now: number; max: number; dis: string | null }>(`(() => {
      const h = document.querySelector('.split-handle[data-split-name="list"]');
      return {
        min: Number(h.getAttribute("aria-valuemin")),
        now: Number(h.getAttribute("aria-valuenow")),
        max: Number(h.getAttribute("aria-valuemax")),
        dis: h.getAttribute("aria-disabled"),
      };
    })()`);
    expect(minMax700).toEqual({ min: 256, now: 320, max: 320, dis: null });
  }, 60_000);

  test("UX23: dragging in Settings persists across reload and applies to You, Sites, Waiting, Activity (all tabs), and Vault on first drawing", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, "/settings", ".ld-list-pane");
    const beforeW = await page!.evaluate<number>(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width)`);
    await dragListHandle(page!, -80);
    const chosenW = await page!.evaluate<number>(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width)`);
    expect(chosenW).toBeLessThan(beforeW - 60);
    expect(chosenW).toBeGreaterThanOrEqual(256);

    const stored = await page!.evaluate<Record<string, number>>(`JSON.parse(localStorage.getItem("atom.panes") || "{}")`);
    expect(Object.keys(stored)).toEqual(["list"]);
    expect(Math.round(stored.list! * 16)).toBe(chosenW);

    // Reload keeps the exact width on first draw.
    await page!.reload();
    expect(await page!.until(`document.querySelector(".ld-list-pane") !== null`)).toBe(true);
    const reloaded = await page!.evaluate<{ w: number; ariaNow: number }>(`(() => ({
      w: Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width),
      ariaNow: Number(document.querySelector('.split-handle[data-split-name="list"]').getAttribute("aria-valuenow")),
    }))()`);
    expect(Math.abs(reloaded.w - chosenW)).toBeLessThanOrEqual(1);
    expect(Math.abs(reloaded.ariaNow - chosenW)).toBeLessThanOrEqual(1);

    // Same width on first drawing in all six places (and all three Activity split tabs).
    for (const [path, sel] of [
      ["/you", ".ld-list-pane"],
      ["/sites", ".sites-list-pane"],
      ["/waiting", ".waiting-list-pane"],
      ["/activity", ".activity-list-pane"],
      ["/activity/triggers", ".activity-list-pane"],
      ["/activity/agents", ".activity-list-pane"],
      ["/vault", ".vault-list-pane"],
    ] as const) {
      await page!.go(`${origin}${path}`);
      expect(await page!.until(`document.querySelector(${JSON.stringify(sel)}) !== null`), `first draw ${path}`).toBe(true);
      const got = await page!.evaluate<{ w: number; ariaNow: number }>(`(() => ({
        w: Math.round(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().width),
        ariaNow: Number(document.querySelector('.split-handle[data-split-name="list"]').getAttribute("aria-valuenow")),
      }))()`);
      expect(Math.abs(got.w - chosenW), `${path} width ${got.w} vs ${chosenW}`).toBeLessThanOrEqual(1);
      expect(Math.abs(got.ariaNow - chosenW), `${path} aria ${got.ariaNow} vs ${chosenW}`).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  test("UX23: 14.5 rem stored width is clamped to the shared 16 rem ListDetail minimum across Sites and Settings without overwriting storage", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ list: 14.5 }));`);
    await goAndWait(page!, "/sites", ".sites-list-pane");
    const sitesState = await page!.evaluate<{ w: number; min: number; stored: number }>(`({
      w: Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width),
      min: Number(document.querySelector('.split-handle[data-split-name="list"]').getAttribute("aria-valuemin")),
      stored: JSON.parse(localStorage.getItem("atom.panes")).list,
    })`);
    expect(sitesState).toEqual({ w: 256, min: 256, stored: 14.5 });

    await goAndWait(page!, "/settings", ".ld-list-pane");
    const settingsState = await page!.evaluate<{ w: number; min: number; stored: number }>(`({
      w: Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width),
      min: Number(document.querySelector('.split-handle[data-split-name="list"]').getAttribute("aria-valuemin")),
      stored: JSON.parse(localStorage.getItem("atom.panes")).list,
    })`);
    expect(settingsState).toEqual({ w: 256, min: 256, stored: 14.5 });

    await goAndWait(page!, "/sites", ".sites-list-pane");
    const backSites = await page!.evaluate<{ w: number; min: number; stored: number }>(`({
      w: Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width),
      min: Number(document.querySelector('.split-handle[data-split-name="list"]').getAttribute("aria-valuemin")),
      stored: JSON.parse(localStorage.getItem("atom.panes")).list,
    })`);
    expect(backSites).toEqual({ w: 256, min: 256, stored: 14.5 });
  }, 45_000);

  test("UX23: dragging in Waiting keeps a half-typed answer, focus, and scroll; dragging in Vault with secret hidden keeps panes mounted, sends nothing, and selects no text; revealed value survives resize", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);

    // Waiting: open ask with text input, scroll list, type half an answer, drag divider.
    await goAndWait(page!, `/waiting/${askRunId}`, ".waiting-list-pane");
    expect(await page!.until(`document.querySelector(".ask-detail textarea, .ask-detail input[type='text']") !== null`)).toBe(true);
    const beforeScrollTop = await page!.evaluate<number>(`(() => {
      window.__waitingListEl = document.querySelector(".waiting-list-pane");
      window.__waitingDetailEl = document.querySelector(".waiting-detail-pane");
      window.__waitingListEl.scrollTop = 120;
      const inp = document.querySelector(".ask-detail textarea, .ask-detail input[type='text']");
      inp.focus();
      return window.__waitingListEl.scrollTop;
    })()`);
    expect(beforeScrollTop).toBeGreaterThan(0);
    await typeInPage(page!, "Draft half answer");
    await ownReadsEnded(page!, ["/api/v1/me/asks", "/api/v1/system/update", "/api/v1/system/notifications"]);
    const waitingBefore = await page!.evaluate<{ val: string; reqStart: number }>(`({
      val: document.querySelector(".ask-detail textarea, .ask-detail input[type='text']").value,
      reqStart: performance.now(),
    })`);
    expect(waitingBefore.val).toBe("Draft half answer");

    await dragListHandle(page!, 60);
    const waitingAfter = await page!.evaluate<{
      sameList: boolean;
      sameDetail: boolean;
      val: string;
      focusedIsInput: boolean;
      scrollTop: number;
      selection: string;
      nonChunkReqs: string[];
    }>(`(() => ({
      sameList: document.querySelector(".waiting-list-pane") === window.__waitingListEl,
      sameDetail: document.querySelector(".waiting-detail-pane") === window.__waitingDetailEl,
      val: document.querySelector(".ask-detail textarea, .ask-detail input[type='text']").value,
      focusedIsInput: document.activeElement === document.querySelector(".ask-detail textarea, .ask-detail input[type='text']"),
      scrollTop: document.querySelector(".waiting-list-pane").scrollTop,
      selection: String(window.getSelection() || ""),
      nonChunkReqs: performance.getEntriesByType("resource").filter(e => e.startTime >= ${JSON.stringify(waitingBefore.reqStart)}).map(e => new URL(e.name).pathname).filter(p => !/^\\/chunk-[^/]+\\.js$/.test(p)),
    }))()`);
    expect(waitingAfter).toEqual({
      sameList: true,
      sameDetail: true,
      val: "Draft half answer",
      focusedIsInput: true,
      scrollTop: beforeScrollTop,
      selection: "",
      nonChunkReqs: [],
    });

    // Vault (hidden): dragging resizes without remounting, selects no text, sends nothing, and keeps secret hidden.
    await goAndWait(page!, "/vault/service_key", ".vault-list-pane");
    expect(await page!.until(`document.querySelector(".vault-detail-pane")?.textContent?.includes("Outbound signing key")`)).toBe(true);
    await ownReadsEnded(page!, ["/api/v1/me/asks", "/api/v1/system/update", "/api/v1/vault"]);
    const vaultBeforeHidden = await page!.evaluate<{ w: number; reqCount: number; hasDialog: boolean; leaked: boolean }>(`(() => {
      window.__vaultListEl = document.querySelector(".vault-list-pane");
      window.__vaultDetailEl = document.querySelector(".vault-detail-pane");
      return {
        w: Math.round(window.__vaultListEl.getBoundingClientRect().width),
        reqCount: performance.getEntriesByType("resource").length,
        hasDialog: document.querySelector("dialog[open]") !== null,
        leaked: document.body.textContent.includes("dummy-list-split-secret-value"),
      };
    })()`);
    expect(vaultBeforeHidden.hasDialog).toBe(false);
    expect(vaultBeforeHidden.leaked).toBe(false);
    await dragListHandle(page!, -48);
    const vaultAfterHidden = await page!.evaluate<{
      sameList: boolean;
      sameDetail: boolean;
      w: number;
      hasDialog: boolean;
      leaked: boolean;
      selection: string;
      nonChunkReqs: string[];
    }>(`({
      sameList: document.querySelector(".vault-list-pane") === window.__vaultListEl,
      sameDetail: document.querySelector(".vault-detail-pane") === window.__vaultDetailEl,
      w: Math.round(document.querySelector(".vault-list-pane").getBoundingClientRect().width),
      hasDialog: document.querySelector("dialog[open]") !== null,
      leaked: document.body.textContent.includes("dummy-list-split-secret-value"),
      selection: String(window.getSelection() || ""),
      nonChunkReqs: performance.getEntriesByType("resource").slice(${JSON.stringify(vaultBeforeHidden.reqCount)}).map(e => new URL(e.name).pathname).filter(p => !/^\\/chunk-[^/]+\\.js$/.test(p)),
    })`);
    expect(vaultAfterHidden.sameList).toBe(true);
    expect(vaultAfterHidden.sameDetail).toBe(true);
    expect(vaultAfterHidden.w).toBeLessThan(vaultBeforeHidden.w - 30);
    expect(vaultAfterHidden.hasDialog).toBe(false);
    expect(vaultAfterHidden.leaked).toBe(false);
    expect(vaultAfterHidden.selection).toBe("");
    expect(vaultAfterHidden.nonChunkReqs).toEqual([]);

    // Vault (revealed in modal sheet): resizing the desktop window keeps panes mounted and revealed value intact.
    expect(await clickWhen(page!, `[...document.querySelectorAll(".vault-detail-pane button")].find(b => b.textContent?.trim() === "Show")`)).toBe(true);
    expect(await page!.until(`document.querySelector("dialog[open] #vault-proof-password") !== null`)).toBe(true);
    await page!.evaluate(`(() => {
      const inp = document.querySelector("dialog[open] #vault-proof-password");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, ${JSON.stringify(ADMIN.password)});
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await page!.until(`document.querySelector('dialog[open] button[type="submit"]:not([disabled])') !== null`)).toBe(true);
    const reqBeforeShow = await page!.evaluate<number>(`performance.getEntriesByType("resource").length`);
    await page!.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await page!.until(`document.querySelector("dialog[open] #vault-revealed-value") !== null`)).toBe(true);
    // Showing a value reads the list of secrets once more, and that read may end after the value is drawn.
    await ownReadsEnded(page!, ["/api/v1/vault"], reqBeforeShow);
    const reqBeforeResize = await page!.evaluate<number>(`performance.getEntriesByType("resource").length`);
    await setDesktop(page!, 1400, 800);
    await setDesktop(page!, 1280, 800);
    const vaultAfterRevealed = await page!.evaluate<{ sameList: boolean; sameDetail: boolean; val: string; selection: string; nonChunkReqs: string[] }>(`({
      sameList: document.querySelector(".vault-list-pane") === window.__vaultListEl,
      sameDetail: document.querySelector(".vault-detail-pane") === window.__vaultDetailEl,
      val: document.querySelector("dialog[open] #vault-revealed-value")?.value ?? "",
      selection: String(window.getSelection() || ""),
      nonChunkReqs: performance.getEntriesByType("resource").slice(${JSON.stringify(reqBeforeResize)}).map(e => new URL(e.name).pathname).filter(p => !/^\\/chunk-[^/]+\\.js$/.test(p)),
    })`);
    expect(vaultAfterRevealed).toEqual({
      sameList: true,
      sameDetail: true,
      val: "dummy-list-split-secret-value",
      selection: "",
      nonChunkReqs: [],
    });
  }, 60_000);

  test("UX23: crossing 62.5 em in Settings never remounts panes; wrapper supports Escape, arrows, Home/End, single-line fit/reset; touch and phone hide dividers", async () => {
    await setDesktop(page!, 820, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, "/settings", ".ld-list-pane");
    await page!.evaluate(`(() => { window.__ldList = document.querySelector(".ld-list-pane"); window.__ldDetail = document.querySelector(".ld-detail-pane"); })()`);
    await setDesktop(page!, 1280, 800);
    expect(await page!.evaluate<boolean>(`document.querySelector(".ld-list-pane") === window.__ldList && document.querySelector(".ld-detail-pane") === window.__ldDetail`)).toBe(true);
    expect(await page!.evaluate<number>(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width)`)).toBe(400);
    await setDesktop(page!, 820, 800);
    expect(await page!.evaluate<boolean>(`document.querySelector(".ld-list-pane") === window.__ldList && document.querySelector(".ld-detail-pane") === window.__ldDetail`)).toBe(true);
    expect(await page!.evaluate<number>(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width)`)).toBe(320);

    // Wrapper ARIA, Escape, arrow keys, Home/End on Settings @ 1280.
    await setDesktop(page!, 1280, 800);
    const meta = await page!.evaluate<{ role: string | null; ctrl: string | null; label: string | null; min: number; now: number; max: number; text: string | null }>(`(() => {
      const h = document.querySelector('.split-handle[data-split-name="list"]');
      return {
        role: h.getAttribute("role"),
        ctrl: h.getAttribute("aria-controls"),
        label: h.getAttribute("aria-label"),
        min: Number(h.getAttribute("aria-valuemin")),
        now: Number(h.getAttribute("aria-valuenow")),
        max: Number(h.getAttribute("aria-valuemax")),
        text: h.getAttribute("aria-valuetext"),
      };
    })()`);
    expect(meta).toEqual({ role: "separator", ctrl: "settings-list", label: "Width of the list", min: 256, now: 400, max: 620, text: "400 pixels" });

    // Escape cancels drag without saving.
    await dragListHandle(page!, -80, { mode: "escape" });
    expect(await page!.evaluate<number>(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width)`)).toBe(400);
    expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`)).toBeNull();

    // Keyboard arrows, Home, End.
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="list"]').focus()`);
    await dispatchKey(page!, "ArrowLeft", "ArrowLeft", 37);
    expect(await page!.until(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width) === 384`)).toBe(true);
    await dispatchKey(page!, "Home", "Home", 36);
    expect(await page!.until(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width) === 256`)).toBe(true);
    await dispatchKey(page!, "End", "End", 35);
    expect(await page!.until(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width) === 620`)).toBe(true);

    // Single-line double-click and Enter auto-fit on Sites fits the long hostname without jumping to max, and resets back to 400 px.
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ list: 16 }));`);
    await goAndWait(page!, "/sites", ".sites-list-pane");
    await setDesktop(page!, 1600, 800);
    expect(await page!.evaluate<number>(`Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width)`)).toBe(256);
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) > 256`)).toBe(true);
    const sitesFit = await assertTightFit(page!, ".sites-list-pane", ".ld-entry-title", 1, "Sites dblclick");
    expect(sitesFit.paneW).toBeGreaterThan(300);
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.abs(Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) - 400) <= 1`)).toBe(true);

    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ list: 16 }));`);
    await goAndWait(page!, "/sites", ".sites-list-pane");
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="list"]').focus()`);
    await dispatchKey(page!, "Enter", "Enter", 13);
    expect(await page!.until(`Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) > 256`)).toBe(true);
    await assertTightFit(page!, ".sites-list-pane", ".ld-entry-title", 1, "Sites Enter");
    await dispatchKey(page!, "Enter", "Enter", 13);
    expect(await page!.until(`Math.abs(Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) - 400) <= 1`)).toBe(true);

    // Waiting: double-click fits longest ask on <= 2 lines (strictly narrower than max), and Enter after double-click does NOT submit the half-typed answer.
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, `/waiting/${askRunId}`, ".waiting-list-pane");
    expect(await page!.until(`document.querySelector(".ask-detail textarea, .ask-detail input[type='text']") !== null`)).toBe(true);
    await page!.evaluate(`(() => {
      const inp = document.querySelector(".ask-detail textarea, .ask-detail input[type='text']");
      inp.focus();
      window.__answerPosts = 0;
      const origFetch = window.fetch.bind(window);
      window.__origFetchForWaitingEnter = origFetch;
      window.fetch = (...args) => {
        const url = typeof args[0] === "string" ? args[0] : args[0]?.url ?? "";
        const method = (args[1]?.method ?? "GET").toUpperCase();
        if (method === "POST" && url.includes("/answer")) window.__answerPosts++;
        return origFetch(...args);
      };
    })()`);
    await typeInPage(page!, "half an ans");
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.round(document.querySelector(".waiting-list-pane").getBoundingClientRect().width) !== 400`)).toBe(true);
    const waitingFit = await measureMaxLines(page!, ".waiting-list-pane", ".ld-entry-title");
    expect(waitingFit.maxLines).toBeLessThanOrEqual(2);
    expect(waitingFit.paneW).toBeLessThan(waitingFit.maxW);
    await expectFocus(page!, `document.activeElement?.matches('.split-handle[data-split-name="list"]') === true`);
    await dispatchKey(page!, "Enter", "Enter", 13);
    expect(await page!.until(`Math.abs(Math.round(document.querySelector(".waiting-list-pane").getBoundingClientRect().width) - 400) <= 1`)).toBe(true);
    const waitingEnterState = await page!.evaluate<{ posts: number; val: string; hasInput: boolean; focusedOnHandle: boolean }>(`({
      posts: window.__answerPosts,
      val: document.querySelector(".ask-detail textarea, .ask-detail input[type='text']")?.value ?? "",
      hasInput: document.querySelector(".ask-detail textarea, .ask-detail input[type='text']") !== null,
      focusedOnHandle: document.activeElement?.matches('.split-handle[data-split-name="list"]') === true,
    })`);
    await page!.evaluate(`if (window.__origFetchForWaitingEnter) { window.fetch = window.__origFetchForWaitingEnter; delete window.__origFetchForWaitingEnter; }`);
    expect(waitingEnterState).toEqual({ posts: 0, val: "half an ans", hasInput: true, focusedOnHandle: true });
    // Verify Waiting auto-fit is tight after restoring handle state.
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.round(document.querySelector(".waiting-list-pane").getBoundingClientRect().width) !== 400`)).toBe(true);
    await assertTightFit(page!, ".waiting-list-pane", ".ld-entry-title", 2, "Waiting dblclick");

    // You: wrapped `.ld-entry-title` at 16 rem fits to 1 line on double-click and resets back to 400 px.
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ list: 16 }));`);
    await goAndWait(page!, "/you", ".ld-list-pane");
    const youBefore = await measureMaxLines(page!, ".ld-list-pane", ".ld-entry-title");
    expect(youBefore.paneW).toBe(256);
    expect(youBefore.maxLines, "You at 16 rem wraps an entry title").toBeGreaterThanOrEqual(2);
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width) > 256`)).toBe(true);
    const youFit = await assertTightFit(page!, ".ld-list-pane", ".ld-entry-title", 1, "You wrapped title fit");
    expect(youFit.paneW).toBeGreaterThan(youBefore.paneW);
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.abs(Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width) - 400) <= 1`)).toBe(true);

    // Activity Triggers, Vault, and Settings: fit puts longest name on 1 line, no overflow, strictly < maxW, and tight.
    await setDesktop(page!, 1600, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, "/activity/triggers", ".activity-list-pane");
    expect(await page!.until(`document.querySelectorAll(".activity-list-pane .ld-entry-title").length > 0`)).toBe(true);
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.round(document.querySelector(".activity-list-pane").getBoundingClientRect().width) !== 400`)).toBe(true);
    await assertTightFit(page!, ".activity-list-pane", ".ld-entry-title", 1, "Activity Triggers fit");

    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, "/vault", ".vault-list-pane");
    expect(await page!.until(`document.querySelectorAll(".vault-list-pane .ld-entry-title").length >= 2`)).toBe(true);
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.round(document.querySelector(".vault-list-pane").getBoundingClientRect().width) !== 400`)).toBe(true);
    await assertTightFit(page!, ".vault-list-pane", ".ld-entry-title", 1, "Vault fit");

    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, "/settings", ".ld-list-pane");
    await doubleClickHandle(page!);
    expect(await page!.until(`Math.round(document.querySelector(".ld-list-pane").getBoundingClientRect().width) !== 400`)).toBe(true);
    await assertTightFit(page!, ".ld-list-pane", ".ld-entry-title", 1, "Settings fit");

    // UX23: Opening and closing a detail never remounts either pane in Waiting or Vault.
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, "/waiting", ".waiting-list-pane");
    await page!.evaluate(`window.__waitingPaneRef = document.querySelector(".waiting-list-pane"); window.__waitingDetailRef = document.querySelector(".waiting-detail-pane");`);
    await page!.evaluate(`document.querySelector('.waiting-list-pane [data-live-id]')?.click()`);
    expect(await page!.until(`location.pathname.startsWith("/waiting/") && document.querySelector(".ask-detail") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".waiting-list-pane") === window.__waitingPaneRef && document.querySelector(".waiting-detail-pane") === window.__waitingDetailRef`)).toBe(true);
    await page!.evaluate(`history.back()`);
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".waiting-list-pane") === window.__waitingPaneRef && document.querySelector(".waiting-detail-pane") === window.__waitingDetailRef`)).toBe(true);

    await goAndWait(page!, "/vault", ".vault-list-pane");
    await page!.evaluate(`window.__vaultPaneRef = document.querySelector(".vault-list-pane"); window.__vaultDetailRef = document.querySelector(".vault-detail-pane");`);
    await page!.evaluate(`document.querySelector('.vault-list-pane .ld-entry')?.click()`);
    expect(await page!.until(`location.pathname.startsWith("/vault/") && document.querySelector(".vault-detail-pane") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".vault-list-pane") === window.__vaultPaneRef && document.querySelector(".vault-detail-pane") === window.__vaultDetailRef`)).toBe(true);
    await page!.evaluate(`history.back()`);
    expect(await page!.until(`location.pathname === "/vault"`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".vault-list-pane") === window.__vaultPaneRef && document.querySelector(".vault-detail-pane") === window.__vaultDetailRef`)).toBe(true);

    // Print mode with a 200-char name never widens panes off a 718 px page.
    const k = atom!.kernel;
    const gw = (await k.byUrn("gateway"))!.id;
    await k.create({
      parent_id: gw,
      doc: { name: `${"long-print-host-".repeat(13)}end.localhost`, type: "gateway.host", serves: { redirect: { to: "/ok", status: 302 } } },
    });
    const triggersRoot = (await triggersOf(k))!;
    await k.create(
      {
        parent_id: triggersRoot.id,
        doc: {
          name: `${"long-print-trigger-".repeat(11)}end`,
          type: "trigger",
          on: { every: "day", at: "09:00" },
          runs: { of: "@test/digest", version: "1.0.0", flow: "digest" },
        },
      },
      adminId,
    );
    await adminAsk("PUT", `/api/v1/vault/${"long_print_secret_".repeat(11)}end`, {
      value: "dummy-print-secret-value",
      description: "Print width check secret",
      current: ADMIN.password,
    });
    await setDesktop(page!, 718, 800);
    await page!.send("Emulation.setEmulatedMedia", {
      media: "print",
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    for (const [path, sel] of [
      ["/sites", ".sites-list-pane"],
      ["/waiting", ".waiting-list-pane"],
      ["/activity/triggers", ".activity-list-pane"],
      ["/vault", ".vault-list-pane"],
    ] as const) {
      await setDesktop(page!, 1280, 800);
      await page!.send("Emulation.setEmulatedMedia", {
        media: "print",
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await goAndWait(page!, path, sel);
      await resize(page!, { width: 718, height: 800, mobile: false }, `innerWidth === 718`);
      await nextFrames(page!, 2);
      const printW = await page!.evaluate<number>(`Math.round(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().width)`);
      expect(printW, `print ${path} width=${printW} <= 718`).toBeLessThanOrEqual(718);
    }
    await page!.send("Emulation.setEmulatedMedia", {
      media: "screen",
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    await setDesktop(page!, 1280, 800);
    await goAndWait(page!, "/settings", ".ld-list-pane");

    // Touch hides divider; phone has no split/divider (uses its own page so the fine-pointer page never enables touch emulation).
    const touchPage = await openChrome(chrome!);
    try {
      await touchPage.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await touchPage.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await signInPage(touchPage);
      await resize(touchPage, { width: 1280, height: 800, mobile: false }, shellReady(800));
      await goAndWait(touchPage, "/settings", ".ld-list-pane");
      expect(await touchPage.evaluate<string>(`getComputedStyle(document.querySelector('.split-handle[data-split-name="list"]')).display`)).toBe("none");
      await resize(touchPage, { width: 390, height: 844, mobile: true }, shellReady(844));
      await goAndWait(touchPage, "/settings", ".ld-phone-list-pane");
      expect(await touchPage.evaluate<number>(`document.querySelectorAll('.split-handle[data-split-name="list"]').length`)).toBe(0);
    } finally {
      await touchPage.close();
    }
  }, 90_000);

  test("UX5, SH22: late TriggerDetail chunk at 390 px keeps TopBar and Back while waiting, when blocked, and after update", async () => {
    let chunkMode: "pass" | "hold" | "fail" = "pass";
    let spoofUpdatedHtml = false;
    const holdState: { release: (() => void) | null } = { release: null };
    let heldChunkSeen = false;
    let triggerChunkPath: string | null = null;

    const noCacheHeaders = (h: Headers) => {
      const out = new Headers(h);
      out.set("cache-control", "no-store");
      out.delete("etag");
      out.delete("content-encoding");
      out.delete("content-length");
      return out;
    };

    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        const upstream = `http://127.0.0.1:${atom!.port}${u.pathname}${u.search}`;
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom!.port}`);
        if (headers.has("origin")) headers.set("origin", `http://localhost:${atom!.port}`);
        const res = await fetch(upstream, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body });
        if (u.pathname === "/" && spoofUpdatedHtml && req.headers.get("sec-fetch-mode") !== "navigate") {
          const html = (await res.text()).replace(/src="\/[^"]+\.js"/, 'src="/chunk-updated0.js"');
          return new Response(html, { status: res.status, headers: noCacheHeaders(res.headers) });
        }
        if (u.pathname.endsWith(".js") && triggerChunkPath === null) {
          const body = await res.text();
          if (body.includes("Remove trigger") && body.includes("TriggerDetail")) {
            triggerChunkPath = u.pathname;
          }
          if (triggerChunkPath === u.pathname && chunkMode !== "pass") {
            if (chunkMode === "hold") {
              heldChunkSeen = true;
              await new Promise<void>(r => { holdState.release = r; });
              return new Response(body, { status: 200, headers: noCacheHeaders(res.headers) });
            }
            return new Response("chunk unavailable", { status: 503, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
          }
          return new Response(body, { status: res.status, headers: noCacheHeaders(res.headers) });
        }
        if (triggerChunkPath !== null && u.pathname === triggerChunkPath) {
          if (chunkMode === "hold") {
            heldChunkSeen = true;
            await new Promise<void>(r => { holdState.release = r; });
            return new Response(await res.text(), { status: res.status, headers: noCacheHeaders(res.headers) });
          }
          if (chunkMode === "fail") {
            return new Response("chunk unavailable", { status: 503, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
          }
          return new Response(await res.text(), { status: res.status, headers: noCacheHeaders(res.headers) });
        }
        if (u.pathname.endsWith(".js")) {
          return new Response(await res.text(), { status: res.status, headers: noCacheHeaders(res.headers) });
        }
        return res;
      },
    });

    const proxyOrigin = `http://localhost:${proxy.port}`;
    const p2 = await openChrome(chrome!);
    try {
      await p2.send("Network.enable");
      await p2.send("Network.setCacheDisabled", { cacheDisabled: true });
      await p2.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await p2.go(`${proxyOrigin}/`);
      await resize(p2, { width: 390, height: 844, mobile: true }, shellReady(844));
      expect(await p2.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
      if (!(await p2.evaluate<boolean>(`!!document.querySelector(".home-title")`))) {
        await showPasswordSignIn(p2);
        await p2.evaluate(`(() => {
          const inputs = [...document.querySelectorAll(".sign-in input")];
          const set = (el, v) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          set(inputs[0], ${JSON.stringify(ADMIN.name)});
          set(inputs[1], ${JSON.stringify(ADMIN.password)});
          document.querySelector(".sign-in form").requestSubmit();
        })()`);
        expect(await p2.until(`document.querySelector(".home-title")`)).toBe(true);
      }

      // 0) Plain loads never move focus off document.body (desktop Agents, desktop Trigger detail, phone Agents).
      await resize(p2, { width: 1280, height: 800, mobile: false }, shellReady(800));
      await p2.go(`${proxyOrigin}/activity/agents`);
      expect(await p2.until(`document.querySelector(".activity-view") !== null && !document.querySelector(".waiting")`)).toBe(true);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "plain load /activity/agents @ 1280").toBe(true);

      await p2.go(`${proxyOrigin}/activity/triggers/${triggerId}`);
      expect(await p2.until(`document.querySelector(".ld-detail-title") !== null`)).toBe(true);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "plain load /activity/triggers/<id> @ 1280").toBe(true);

      await resize(p2, { width: 390, height: 844, mobile: true }, shellReady(844));
      await p2.go(`${proxyOrigin}/activity/agents`);
      expect(await p2.until(`document.querySelector(".activity-view") !== null && !document.querySelector(".waiting")`)).toBe(true);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "plain load /activity/agents @ 390").toBe(true);

      // 1) Hold TriggerDetail chunk while navigating from Triggers list to Trigger detail: TopBar + Back stand while waiting, then focus ends on title.
      chunkMode = "hold";
      await p2.go(`${proxyOrigin}/activity/triggers`);
      expect(await clickWhen(p2, `document.querySelector(".activity-view .ld-phone-row")`)).toBe(true);
      // Wait for LazyTriggerDetail's framed loading state (TopBar Back + body h1 title + Waiting).
      expect(await p2.until(`document.querySelector(".top-bar .back")?.getAttribute("aria-label") === "Back to Triggers" && document.querySelector(".main h1.ld-detail-title") !== null && document.querySelector(".activity-view .waiting") !== null`)).toBe(true);
      await nextFrames(p2, 2);
      expect(heldChunkSeen).toBe(true);
      holdState.release?.();
      expect(await p2.until(`document.querySelector(".ld-detail-title") !== null`)).toBe(true);
      await nextFrames(p2, 2);
      await expectFocus(p2, `document.activeElement === document.querySelector(".ld-detail-title")`, { label: "held nav finishes on trigger title" });

      // 2) Block TriggerDetail chunk on plain load: Back stands, Try again shown, focus stays on body; pressing Try again ends on title.
      chunkMode = "fail";
      if ((await p2.evaluate<string>(`location.pathname`)) === `/activity/triggers/${triggerId}`) {
        await p2.reload();
      } else {
        await p2.go(`${proxyOrigin}/activity/triggers/${triggerId}`);
      }
      expect(await p2.until(`document.querySelector(".top-bar .back")?.getAttribute("aria-label") === "Back to Triggers" && [...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "plain load blocked chunk stays on body").toBe(true);

      chunkMode = "pass";
      expect(await clickWhen(p2, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Try again")`, { focus: true })).toBe(true);
      expect(await p2.until(`document.querySelector(".ld-detail-title") !== null`)).toBe(true);
      await nextFrames(p2, 2);
      await expectFocus(p2, `document.activeElement === document.querySelector(".ld-detail-title")`, { label: "Try again ends on trigger title" });

      // 3) Block TriggerDetail chunk + spoof updated entry HTML: one Reload banner shown with Back standing and focus staying on body.
      chunkMode = "fail";
      spoofUpdatedHtml = true;
      await p2.reload();
      expect(await p2.until(`document.querySelector(".top-bar .back")?.getAttribute("aria-label") === "Back to Triggers" && [...document.querySelectorAll("button")].filter(b => b.textContent?.trim() === "Reload").length === 1`)).toBe(true);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "plain load updated chunk stays on body").toBe(true);
    } finally {
      holdState.release?.();
      await p2.close();
      proxy.stop(true);
    }
  }, 60_000);
});

async function pWaitForMain(p: Page): Promise<boolean> {
  return await p.until(`document.querySelector(".main") !== null && !document.querySelector(".waiting")`);
}

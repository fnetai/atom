// UX1, UX4, UX7, UX20, UX23: end-to-end Chrome tests for shared `ListSplit` (`localStorage["atom.panes"].list`)
// across You, Settings, Sites, Waiting, Activity (Runs, Triggers, Agents), and Vault.
// Every drag uses real mouse input via `handlePoint` from `src/server/testing/panes.ts`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { archive } from "./registry/files/testing";
import { chance, runsOf, SOURCE } from "./runs/places";
import { docOf as runDocOf } from "./runs/said";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  shellReady,
  showPasswordSignIn,
  typeInPage,
  type Page,
} from "./testing/chrome";
import { handlePoint } from "./testing/panes";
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

async function setDesktop(p: Page, width: number, height = 800): Promise<void> {
  await p.send("Emulation.setTouchEmulationEnabled", { enabled: false });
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

async function mouseMoveSteps(p: Page, fromX: number, toX: number, y: number, steps = 5): Promise<void> {
  for (let i = 1; i <= steps; i++) {
    const x = fromX + ((toX - fromX) * i) / steps;
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  }
}

async function dragListHandle(
  p: Page,
  deltaX: number,
  opts: { mode?: "up" | "escape"; steps?: number } = {},
): Promise<void> {
  const mode = opts.mode ?? "up";
  const { x: startX, y } = await handlePoint(p, '.split-handle[data-split-name="list"]');
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: startX, y, button: "left", buttons: 1, clickCount: 1 });
  await nextFrames(p, 2);
  if (Math.abs(deltaX) > 0) {
    await mouseMoveSteps(p, startX, startX + deltaX, y, opts.steps ?? 5);
    await nextFrames(p, 2);
  }
  const endX = startX + deltaX;
  if (mode === "escape") {
    await dispatchKey(p, "Escape", "Escape", 27);
  }
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  await nextFrames(p, 2);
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
  expect(await p.until(`document.querySelector(${JSON.stringify(selector)}) !== null && !document.querySelector(".waiting")`), `waiting for ${selector} on ${path}`).toBe(true);
  await nextFrames(p, 2);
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
  const adminId = (await adminAsk("GET", "/api/v1/me")).body.user.id as string;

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
          name: "Morning digest",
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
          say: "Review quarterly budget summary",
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

  // Vault secret.
  expect((await adminAsk("PUT", "/api/v1/vault/service_key", { value: "dummy-list-split-secret-value", description: "Outbound signing key", current: ADMIN.password })).status).toBe(201);

  page = await openChrome(chrome, { finePointer: true });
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
      { name: "sites", path: "/sites", sel: ".sites-list-pane", expected: { 700: null, 820: null, 1000: null, 1280: 224, 1600: 224 } },
      { name: "waiting", path: "/waiting", sel: ".waiting-list-pane", expected: { 700: null, 820: null, 1000: null, 1280: 352, 1600: 352 } },
      { name: "activity-runs", path: "/activity", sel: ".activity-list-pane", expected: { 700: null, 820: null, 1000: null, 1280: 352, 1600: 352 } },
      { name: "activity-triggers", path: "/activity/triggers", sel: ".activity-list-pane", expected: { 700: null, 820: null, 1000: null, 1280: 352, 1600: 352 } },
      { name: "activity-agents", path: "/activity/agents", sel: ".activity-list-pane", expected: { 700: null, 820: null, 1000: null, 1280: 352, 1600: 352 } },
      { name: "vault", path: "/vault", sel: ".vault-list-pane", expected: { 700: null, 820: null, 1000: null, 1280: 352, 1600: 352 } },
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
          expect(await page!.until(`document.querySelector(${JSON.stringify(c.sel)}) !== null && !document.querySelector(".waiting")`), `${c.name} @ ${vw} split ready`).toBe(true);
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

  test("UX23: 14.5 rem chosen in Sites is clamped to 16 rem in Settings without overwriting storage, then returns to 14.5 rem in Sites", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ list: 14.5 }));`);
    await goAndWait(page!, "/sites", ".sites-list-pane");
    const sitesState = await page!.evaluate<{ w: number; min: number; stored: number }>(`({
      w: Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width),
      min: Number(document.querySelector('.split-handle[data-split-name="list"]').getAttribute("aria-valuemin")),
      stored: JSON.parse(localStorage.getItem("atom.panes")).list,
    })`);
    expect(sitesState).toEqual({ w: 232, min: 224, stored: 14.5 });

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
    expect(backSites).toEqual({ w: 232, min: 224, stored: 14.5 });
  }, 45_000);

  test("UX23: dragging in Waiting keeps a half-typed answer, focus, and scroll; dragging in Vault keeps an open sheet, sends nothing, and selects no text", async () => {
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
    const waitingBefore = await page!.evaluate<{ val: string; reqCount: number }>(`({
      val: document.querySelector(".ask-detail textarea, .ask-detail input[type='text']").value,
      reqCount: performance.getEntriesByType("resource").length,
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
      nonChunkReqs: performance.getEntriesByType("resource").slice(${JSON.stringify(waitingBefore.reqCount)}).map(e => new URL(e.name).pathname).filter(p => !/^\\/chunk-[^/]+\\.js$/.test(p)),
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
    await page!.evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);
    expect(await page!.until(`document.querySelector("dialog[open] #vault-revealed-value") !== null`)).toBe(true);
    const reqBeforeResize = await page!.evaluate<number>(`performance.getEntriesByType("resource").length`);
    await setDesktop(page!, 1400, 800);
    await setDesktop(page!, 1280, 800);
    const vaultAfterRevealed = await page!.evaluate<{ sameList: boolean; sameDetail: boolean; val: string; selection: string; reqDelta: number }>(`({
      sameList: document.querySelector(".vault-list-pane") === window.__vaultListEl,
      sameDetail: document.querySelector(".vault-detail-pane") === window.__vaultDetailEl,
      val: document.querySelector("dialog[open] #vault-revealed-value")?.value ?? "",
      selection: String(window.getSelection() || ""),
      reqDelta: performance.getEntriesByType("resource").length - ${JSON.stringify(reqBeforeResize)},
    })`);
    expect(vaultAfterRevealed).toEqual({
      sameList: true,
      sameDetail: true,
      val: "dummy-list-split-secret-value",
      selection: "",
      reqDelta: 0,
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

    // Single-line double-click and Enter auto-fit on Sites fits the long hostname and resets back to 224 px on second press.
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await goAndWait(page!, "/sites", ".sites-list-pane");
    const hp1 = await handlePoint(page!, '.split-handle[data-split-name="list"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp1.x, y: hp1.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp1.x, y: hp1.y, button: "left", clickCount: 2 });
    expect(await page!.until(`Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) > 300`)).toBe(true);
    const hp2 = await handlePoint(page!, '.split-handle[data-split-name="list"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
    expect(await page!.until(`Math.abs(Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) - 224) <= 1`)).toBe(true);

    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="list"]').focus()`);
    await dispatchKey(page!, "Enter", "Enter", 13);
    expect(await page!.until(`Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) > 300`)).toBe(true);
    await dispatchKey(page!, "Enter", "Enter", 13);
    expect(await page!.until(`Math.abs(Math.round(document.querySelector(".sites-list-pane").getBoundingClientRect().width) - 224) <= 1`)).toBe(true);

    // Touch hides divider; phone has no split/divider.
    await page!.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await page!.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "hover", value: "none" },
        { name: "pointer", value: "coarse" },
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('.split-handle[data-split-name="list"]')).display`)).toBe("none");
    await resize(page!, { width: 390, height: 844, mobile: true }, shellReady(844));
    await goAndWait(page!, "/settings", ".ld-phone-list-pane");
    expect(await page!.evaluate<number>(`document.querySelectorAll('.split-handle[data-split-name="list"]').length`)).toBe(0);
  }, 60_000);
});

async function pWaitForMain(p: Page): Promise<boolean> {
  return await p.until(`document.querySelector(".main") !== null && !document.querySelector(".waiting")`);
}

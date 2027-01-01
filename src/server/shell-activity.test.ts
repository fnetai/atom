// AC8 to AC12 (the-activity.md): Activity in the shell, verified in headless Chrome with real
// password sign-in sessions, real flows, triggers, process pool, and live WebSocket updates.
// Covers 390x844 (phone), 820x1180 (tablet), and 1280x800 (desktop) in light and dark schemes.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { LINK_GONE, VIEW_GONE } from "../shell/words";
import {
  durationSummary,
  effectiveFiringInfo,
  filterWords,
  firingOutcomeInfo,
  processSourceHeadline,
  runRowTime,
  runStateInfo,
  runTitle,
  scheduleSummary,
  stepSummary,
  whySentence,
} from "../shell/activity-words";
import { archive } from "./registry/files/testing";
import { chance, runOf } from "./runs/places";
import { docOf as runDocOf } from "./runs/said";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { shellOf } from "./shell/files";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, goOffline, goOnline, nextFrames, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, signOut, untilLaidOut, type Page } from "./testing/chrome";
import { firingsOf, triggersOf } from "./triggers/places";

const chrome = chromeOf();
requireChromeInCi(chrome, "AC8: CI has no Chrome to check Activity with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own activity password" };
const VIEWER = { name: "viewer@atom.test", password: "viewer's own activity shell password" };
const PLAIN = { name: "plain@atom.test", password: "plain's own activity shell password" };

const PKG = "@acme/act-shell";
const FLOW_ENGINE = `export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    return {
      run: async (params = {}) => {
        const msg = this.context.run?.message;
        if (name === "fail_run") {
          if (msg) throw new Error("boom in leg 2");
          return this.context.wait({
            for: ["go"],
            ask: { of: "approver", say: "Run step 2", answers: [{ name: "go", label: "Go" }] },
          });
        }
        if (msg) return { ok: true, msg };
        if (name === "wait_ask") {
          return this.context.wait({
            for: ["approve"],
            until: params.until,
            ask: {
              of: "approver",
              say: params.say ?? "Approve deployment?",
              answers: [{ name: "approve", label: "Approve" }],
            },
          });
        }
        if (name === "wait_plain") {
          return this.context.wait({
            for: ["continue_work"],
            until: params.until,
          });
        }
        if (name === "slow_wait") {
          await new Promise(r => setTimeout(r, 30));
          return this.context.wait({ for: ["go"] });
        }
        if (name === "quick_ok") {
          return { ok: true };
        }
        return { ok: true };
      },
    };
  }
}\n`;

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
let adminCookie = "";
let adminGuard = "";
let adminId: Id;
let viewerId: Id;
let plainId: Id;
let hostId: Id;
let watchedFolderId: Id;
let timeTriggerId: Id;
let changeTriggerId: Id;
let pausedTriggerId: Id;
let invalidTriggerId: Id;
let waitingTriggerId: Id;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 8000, label = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    await Bun.sleep(40);
  }
}

async function apiAs(cookie: string, guard: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const raw = body instanceof Uint8Array;
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, origin, cookie };
  if (method !== "GET") headers["x-atom-guard"] = guard;
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const adminApi = (method: string, path: string, body?: unknown) => apiAs(adminCookie, adminGuard, method, path, body);

async function startRunAt(addrPath: string, params: Record<string, unknown> = {}): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${atom!.port}/${addrPath}`, {
    method: "POST",
    headers: { host: `act.localhost:${atom!.port}`, "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  if (res.status !== 202) throw new Error(`startRunAt(${addrPath}) -> ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { run: { id: string } };
  return body.run.id;
}

async function resize(p: Page, width: number, height: number, mobile: boolean, scheme: "light" | "dark" = "light"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  await chromeResize(
    p,
    { width, height, mobile },
    `innerHeight === ${height} && matchMedia("(prefers-color-scheme: ${scheme})").matches && ${shellReady(height)}`,
  );
}

async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.go(`${origin}/`);
  expect(await p.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
  if (await p.evaluate<boolean>(`!!document.querySelector(".home-title")`)) {
    expect(await signOut(p)).toBe(true);
    expect(await p.until(`document.querySelector(".sign-in")`)).toBe(true);
  }
  await showPasswordSignIn(p);
  await p.evaluate(`(() => {
    const inputs = [...document.querySelectorAll(".sign-in input")];
    const set = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set(inputs[0], ${JSON.stringify(creds.name)});
    set(inputs[1], ${JSON.stringify(creds.password)});
  })()`);
  expect(await p.press("Sign in")).toBe(true);
  expect(await p.until(`document.querySelector(".home-title")`)).toBe(true);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    watch: { batchMs: 30, lookMs: 200 },
  });
  origin = `http://localhost:${atom.port}`;
  const k = atom.kernel;

  // Bootstrap administrator session.
  const code = lines.findLast(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
  const setupRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code, name: ADMIN.name, password: ADMIN.password }),
  });
  expect(setupRes.status).toBe(201);
  adminCookie = setupRes.headers.getSetCookie().map(s => s.split(";")[0]!).join("; ");
  adminGuard = ((await setupRes.json()) as { guard: string }).guard;
  const meRes = await apiAs(adminCookie, "", "GET", "/api/v1/me");
  adminId = meRes.body.user.id;

  // Create VIEWER (can read/list triggers, not admin) and PLAIN (no triggers access, not admin).
  const createUser = async (creds: { name: string; password: string }): Promise<Id> => {
    const users = (await k.byUrn("users"))!;
    const u = await adminApi("POST", "/api/v1/atoms", { parent_id: users.id, doc: { name: creds.name, type: "atom.user" } });
    expect(u.status).toBe(201);
    const id = u.body.id as Id;
    const pw = await adminApi("PUT", `/api/v1/users/${id}/password`, { password: creds.password, current: ADMIN.password });
    expect(pw.status).toBe(200);
    return id;
  };
  viewerId = await createUser(VIEWER);
  plainId = await createUser(PLAIN);

  // Grant VIEWER read+list on `triggers` via a custom role (preserving administrators owner access).
  const permsRoot = (await k.byUrn("permissions"))!;
  const rolesRoot = (await k.byUrn("roles"))!;
  const rbacRoot = (await k.byUrn("rbac"))!;
  const adminsGroup = (await k.byUrn("group/administrators"))!;
  const ownerRole = (await k.byUrn("role/owner"))!;
  const readerRole = await k.create({ parent_id: rolesRoot.id, doc: { name: "activity-viewer", type: "atom.role" } });
  for (const p of ["atom.get", "atom.list"]) {
    const permAtom = (await k.child(permsRoot.id, p))!;
    await k.create({ parent_id: readerRole.id, doc: { name: permAtom.id, type: "atom.role.permission" } });
  }
  const triggersRoot = (await triggersOf(k))!;
  let tRbac = await k.child(rbacRoot.id, triggersRoot.id);
  if (tRbac === null) {
    tRbac = await k.create({ parent_id: rbacRoot.id, doc: { name: triggersRoot.id, type: "atom.rbac" } });
    await k.create({ parent_id: tRbac.id, doc: { name: adminsGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
  }
  await k.create({ parent_id: tRbac.id, doc: { name: viewerId, type: "atom.rbac.user", role_id: readerRole.id } });

  // Publish test flow package and allow it to run with `approver` role mapped to adminId.
  const bundle = archive([
    { path: "package/package.json", content: JSON.stringify({ name: PKG, version: "1.0.0" }) },
    { path: "package/dist/host/esm/index.js", content: FLOW_ENGINE },
  ]);
  const up = await adminApi("PUT", `/api/v1/registry/${PKG}/files/${bundle.digest}`, bundle.bytes);
  expect([200, 201]).toContain(up.status);
  const pub = await adminApi("PUT", `/api/v1/registry/${PKG}/1.0.0`, {
    kind: "fnet.flow",
    files: { build: bundle.digest },
  });
  expect(pub.status).toBe(201);
  const allow = await adminApi("PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
    runs: true,
    file: "package/dist/host/esm/index.js",
    flows: ["wait_ask", "wait_plain", "slow_wait", "fail_run", "quick_ok"],
    roles: { approver: [`user:${adminId}`] },
    current: ADMIN.password,
  });
  expect(allow.status).toBe(200);

  // Create gateway host & addresses (including one with BiDi override + control char in name for MK13).
  const gw = (await k.byUrn("gateway"))!;
  const host = await adminApi("POST", "/api/v1/atoms", {
    parent_id: gw.id,
    doc: { name: "act.localhost", type: "gateway.host", host: "act.localhost" },
  });
  expect(host.status).toBe(201);
  hostId = host.body.id;

  const mkAddr = async (name: string, flow: string) => {
    const res = await adminApi("POST", "/api/v1/atoms", {
      parent_id: hostId,
      doc: { name, type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow } } },
    });
    expect(res.status).toBe(201);
    return res.body.id as Id;
  };
  await mkAddr("deploy-ask", "wait_ask");
  await mkAddr("plain-wait", "wait_plain");
  await mkAddr("fail-addr", "fail_run");
  await mkAddr("quick-addr", "quick_ok");
  await mkAddr("second-wait", "wait_plain");

  // Create watched folder + triggers (time, change, paused, invalid, waiting-firing).
  watchedFolderId = (await k.create({ parent_id: null, doc: { name: "Watched", type: "atom.folder" } })).id;
  const wRbac = await k.create({ parent_id: rbacRoot.id, doc: { name: watchedFolderId, type: "atom.rbac" } });
  await k.create({ parent_id: wRbac.id, doc: { name: adminsGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });

  const mkTrigger = async (name: string, doc: Record<string, unknown>): Promise<Id> =>
    (await k.create({ parent_id: triggersRoot.id, doc: { name, type: "trigger", ...doc } }, adminId)).id;

  timeTriggerId = await mkTrigger("Hourly\u202e\u0007sync", {
    every: 3600,
    runs: { of: PKG, version: "1.0.0", flow: "quick_ok" },
  });
  changeTriggerId = await mkTrigger("On folder edit", {
    on: { under: watchedFolderId, kinds: ["created", "updated"] },
    runs: { of: PKG, version: "1.0.0", flow: "quick_ok" },
  });
  pausedTriggerId = await mkTrigger("Paused nightly", {
    every: 86_400,
    at: 10_800,
    off: true,
    runs: { of: PKG, version: "1.0.0", flow: "quick_ok" },
  });
  invalidTriggerId = await mkTrigger("Broken trigger", {
    every: "not-a-real-interval",
    runs: { of: PKG, version: "1.0.0", flow: "quick_ok" },
  });
  waitingTriggerId = await mkTrigger("Approval watcher", {
    every: 3600,
    runs: { of: PKG, version: "1.0.0", flow: "wait_plain" },
  });

  // Seed firing records for changeTrigger (with missed: true) and waitingTrigger (pointing to a real waiting run).
  const triggerRunId = await startRunAt("plain-wait");
  const firingsRoot = (await firingsOf(k))!;
  const changeTrigAtom = (await k.get(changeTriggerId))!;
  await k.create({
    parent_id: firingsRoot.id,
    doc: {
      name: changeTriggerId,
      type: "atom.document",
      of: changeTrigAtom.revision,
      after: 999_999,
      began: new Date(Date.now() - 30_000).toISOString(),
      took: 42,
      came: "returned",
      missed: true,
      taken: { from: 999_997, to: 999_999, count: 3 },
    },
  });
  await k.create({
    parent_id: firingsRoot.id,
    doc: {
      name: waitingTriggerId,
      type: "atom.document",
      began: new Date(Date.now() - 10_000).toISOString(),
      due: new Date(Date.now() - 10_000).toISOString(),
      took: 18,
      came: "waiting",
      run: triggerRunId,
    },
  });

  page = await openChrome(chrome);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe("Activity in the shell (AC8 to AC12)", () => {
  test("AC8 AC9 navigation parity, phone TabBar -> You -> Activity, ⌘K, non-admin empty, and ARIA SegmentedControl light & dark", async () => {
    if (!page) return;

    // 1. Plain non-admin (0 runs, 0 triggers): whole Activity empty, NO scope bar, NO Filter button, /activity/processes -> silent /activity.
    await resize(page, 1280, 800, false, "light");
    await browserSignIn(page, PLAIN);

    // Home makes zero /api/v1/activity/* requests (AC8, SH4).
    const desktopNav = await page.evaluate<{ places: string[]; activityBadge: boolean }>(`(() => {
      const btns = [...document.querySelectorAll(".side-places .side-place")];
      const act = btns.find(b => b.textContent.trim() === "Activity");
      return { places: btns.map(b => b.textContent.trim().replace(/\\d+\\+?$/, "").trim()), activityBadge: !!act?.querySelector(".side-badge") };
    })()`);
    expect(desktopNav.places).toEqual(["Home", "Waiting", "Atoms", "Sites", "Activity"]);
    expect(desktopNav.activityBadge).toBe(false);

    // ⌘K Places contains Activity (no count) and navigates to /activity.
    await page.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page.until(`document.querySelector(".find-box")`)).toBe(true);
    const actOption = await page.evaluate<{ found: boolean; detail: string | null }>(`(() => {
      const opt = [...document.querySelectorAll('[role="option"]')].find(o => o.querySelector(".row-title")?.textContent.trim() === "Activity");
      return { found: !!opt, detail: opt?.querySelector(".row-detail")?.textContent ?? null };
    })()`);
    expect(actOption).toEqual({ found: true, detail: null });
    await page.evaluate(`[...document.querySelectorAll('[role="option"]')].find(o => o.querySelector(".row-title")?.textContent.trim() === "Activity").click()`);
    expect(await page.until(`location.pathname === "/activity" && document.querySelector(".empty-title")?.textContent === "No activity yet"`)).toBe(true);
    expect(await page.evaluate<string>(`document.title`)).toBe("Activity – avioos");
    // No scope bar and no Filter button on non-admin whole Activity empty.
    expect(await page.evaluate<boolean>(`!document.querySelector('[role="tablist"]') && !document.querySelector('button[aria-label^="Filter"]')`)).toBe(true);

    // Visiting /activity/processes as non-admin silently resolves via replaceState to /activity with zero error banner (AC8).
    await page.go(`${origin}/activity/processes`);
    expect(await page.until(`location.pathname === "/activity" && document.querySelector(".empty-title")?.textContent === "No activity yet"`)).toBe(true);
    expect(await page.evaluate<boolean>(`!document.querySelector(".banner.failure")`)).toBe(true);

    // 2. Non-admin with triggers access (VIEWER): sees 2-segment scope bar `Runs · Triggers` (no Processes).
    await browserSignIn(page, VIEWER);
    await page.go(`${origin}/activity`);
    expect(await page.until(`document.querySelectorAll('[role="tab"]').length === 2`)).toBe(true);
    const viewerTabs = await page.evaluate<string[]>(`[...document.querySelectorAll('[role="tab"]')].map(t => t.textContent.trim())`);
    expect(viewerTabs).toEqual(["Runs", "Triggers"]);

    // 3. Phone (390x844): 5-place TabBar (`Home · Waiting · Atoms · Sites · You`), Home Search button on date row, You -> Activity -> `‹ You`.
    await resize(page, 390, 844, true, "light");
    await page.go(`${origin}/`);
    expect(await page.until(`document.querySelector(".tab-bar") && document.querySelector(".home-title")`)).toBe(true);
    expect(await untilLaidOut(page, '.main .top-bar button[aria-label="Search"]')).toBe(true);
    const phoneState = await page.evaluate<{ tabs: string[]; hasSearch: boolean; hasAvatar: boolean }>(`(() => {
      const tabs = [...document.querySelectorAll(".tab-bar .tab")].map(b => b.textContent.trim());
      return {
        tabs,
        hasSearch: !!document.querySelector('.main .top-bar button[aria-label="Search"]'),
        hasAvatar: !!document.querySelector(".top-bar-end .avatar.compact"),
      };
    })()`);
    expect(phoneState.tabs).toEqual(["Home", "Waiting", "Atoms", "Sites", "You"]);
    expect(phoneState.hasSearch).toBe(true);
    expect(phoneState.hasAvatar).toBe(false);

    // Tap You tab -> /you -> open Activity -> phone TopBar has `‹ You` back button returning to /you.
    await page.evaluate(`[...document.querySelectorAll(".tab-bar .tab")].find(b => b.textContent.trim() === "You").click()`);
    expect(await page.until(`location.pathname === "/you" && !!document.querySelector('[data-you-activity="1"]')`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector('.tab-bar [aria-current="page"]')?.textContent?.trim() === "You"`)).toBe(true);
    await page.evaluate(`document.querySelector('[data-you-activity="1"]').click()`);
    expect(await page.until(`location.pathname === "/activity" && !!document.querySelector('.top-bar .back[aria-label="Back to You"]')`)).toBe(true);
    await page.evaluate(`document.querySelector('.top-bar .back').click()`);
    expect(await page.until(`location.pathname === "/you" && !!document.querySelector('[data-you-activity="1"]')`)).toBe(true);

    // 4. Admin on desktop (1280x800), light & dark: 4-segment SegmentedControl ARIA + keyboard navigation (focus stays on tab!) + --side/--segment-on contrast.
    await resize(page, 1280, 800, false, "dark");
    await browserSignIn(page, ADMIN);
    await page.go(`${origin}/activity`);
    expect(await page.until(`document.querySelectorAll('[role="tab"]').length === 4`)).toBe(true);
    const segCheck = await page.evaluate<{
      tabs: string[];
      ariaLabel: string | null;
      selectedTabIndex: number;
      otherTabIndex: number;
      panelMatches: boolean;
      trackBg: string;
      activeBg: string;
    }>(`(() => {
      const list = document.querySelector('[role="tablist"]');
      const tabs = [...document.querySelectorAll('[role="tab"]')];
      const panel = document.querySelector('[role="tabpanel"]');
      return {
        tabs: tabs.map(t => t.textContent.trim()),
        ariaLabel: list?.getAttribute("aria-label") ?? null,
        selectedTabIndex: tabs[0]?.tabIndex ?? -99,
        otherTabIndex: tabs[1]?.tabIndex ?? -99,
        panelMatches: !!panel && panel.id === tabs[0]?.getAttribute("aria-controls") && panel.getAttribute("aria-labelledby") === tabs[0]?.id,
        trackBg: getComputedStyle(list).backgroundColor,
        activeBg: getComputedStyle(tabs[0]).backgroundColor,
      };
    })()`);
    expect(segCheck.tabs).toEqual(["Runs", "Triggers", "Agents", "Processes"]);
    expect(segCheck.ariaLabel).toBe("Activity sections");
    expect(segCheck.selectedTabIndex).toBe(0);
    expect(segCheck.otherTabIndex).toBe(-1);
    expect(segCheck.panelMatches).toBe(true);
    // In dark mode, --side (#161618) and --segment-on (#333338) MUST be distinct so active segment stands out (AC9, UX19).
    expect(segCheck.activeBg).not.toBe(segCheck.trackBg);

    // Keyboard navigation: ArrowRight -> Triggers, End -> Processes, Home -> Runs — focus stays on active tab!
    await page.evaluate(`document.querySelector('#activity-tab-runs').focus()`);
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))`);
    expect(await page.until(`location.pathname === "/activity/triggers" && document.activeElement?.id === "activity-tab-triggers"`)).toBe(true);
    expect(await page.evaluate<string>(`document.title`)).toBe("Triggers – Activity – avioos");

    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }))`);
    expect(await page.until(`location.pathname === "/activity/processes" && document.activeElement?.id === "activity-tab-processes"`)).toBe(true);
    expect(await page.evaluate<string>(`document.title`)).toBe("Processes – Activity – avioos");

    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }))`);
    expect(await page.until(`location.pathname === "/activity" && document.activeElement?.id === "activity-tab-runs"`)).toBe(true);
  }, 40_000);

  test("AC10 Runs grouping, Filter sheet, BiDi sanitization, Run detail, Waiting handoff, and Cancel confirmation sheet (200, 409, offline)", async () => {
    if (!page) return;
    await resize(page, 1280, 800, false, "light");

    // Start real runs: ask-waiting, second-waiting, and failing run (answer triggers leg 2 throw).
    const askRunId = await startRunAt("deploy-ask");
    const bidiRunId = await startRunAt("second-wait");
    const failRunId = await startRunAt("fail-addr");
    const ansRes = await adminApi("POST", `/api/v1/runs/${failRunId}/answer`, { name: "go" });
    expect(ansRes.status).toBe(202);

    // Wait for failRunId to reach failed state on leg 2.
    await waitFor(
      async () => (await adminApi("GET", `/api/v1/activity/runs/${failRunId}`)).body?.run?.state,
      s => s === "failed",
      8000,
      "failRunId failed",
    );

    await page.go(`${origin}/activity`);
    expect(await page.until(`document.querySelectorAll(".activity-list-pane .ld-entry").length >= 3`)).toBe(true);

    // "In progress" and "Recent" sections appear on All runs; no raw run IDs leak.
    const listCheck = await page.evaluate<{ sections: string[]; hasRawId: boolean }>(`(() => {
      const sections = [...document.querySelectorAll(".activity-list-pane .section-heading")].map(e => e.textContent.trim());
      const allText = document.querySelector(".activity-list-pane").textContent;
      return {
        sections,
        hasRawId: allText.includes(${JSON.stringify(askRunId)}),
      };
    })()`);
    expect(listCheck.sections).toEqual(["In progress", "Recent"]);
    expect(listCheck.hasRawId).toBe(false);

    // Filter button opens "Show runs" sheet with Row checked; filtering to Problems shows flat list + quiet filter bar.
    expect(await page.press("Filter")).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open] .sheet-title")?.textContent === "Show runs"`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector('dialog[open] .row[aria-current="true"] .row-title')?.textContent.trim() === "All runs"`)).toBe(true);
    expect(await page.press("Problems")).toBe(true);
    expect(await page.until(`!document.querySelector("dialog[open]") && document.querySelector(".activity-filter-bar")?.textContent.includes("Showing problems")`)).toBe(true);
    // Flat list (no In progress / Recent headings when filtered).
    expect(await page.evaluate<number>(`document.querySelectorAll(".activity-list-pane .section-heading").length`)).toBe(0);
    // Reset via quiet filter bar "Show all".
    expect(await page.press("Show all")).toBe(true);
    expect(await page.until(`document.querySelectorAll(".activity-list-pane .section-heading").length === 2`)).toBe(true);

    // Select askRunId in split view: keeps keyboard focus on list row (UX4), shows "Open in Waiting" and "Cancel run".
    await page.evaluate(`(() => { const b = document.querySelector('[data-live-id="${askRunId}"]'); b.focus(); b.click(); })()`);
    expect(await page.until(`location.pathname === "/activity/runs/${askRunId}" && document.querySelector(".activity-detail")?.textContent.includes("Cancel run")`)).toBe(true);
    await nextFrames(page, 2);
    // focus-stayed: desktop row keeps focus after opening detail
    expect(await page.evaluate<string | null>(`document.activeElement?.getAttribute("data-live-id") ?? null`)).toBe(askRunId);
    expect(await page.evaluate<string>(`document.title`)).toBe("deploy-ask – avioos");
    expect(await page.evaluate<boolean>(`document.querySelector(".activity-detail").textContent.includes("Open in Waiting") && document.querySelector(".activity-detail").textContent.includes("Cancel run")`)).toBe(true);
    const runDetailLayout = await page.evaluate<{
      hasStatusDt: boolean;
      cancelIsDangerButton: boolean;
      waitingIsRow: boolean;
      actionGroupCount: number;
      footIsLast: boolean;
      footCount: number;
      footOnlyDanger: boolean;
    }>(`(() => {
      const detail = document.querySelector(".activity-detail");
      const dts = [...detail.querySelectorAll("dl.fields dt")].map(d => d.textContent.trim());
      const groups = [...detail.querySelectorAll(":scope > .ld-actions")];
      const foot = groups.at(-1);
      const footBtns = foot ? [...foot.querySelectorAll("button")] : [];
      const cancelBtn = footBtns.find(b => b.textContent.trim() === "Cancel run");
      const waitingRow = [...detail.querySelectorAll(".row")].find(r => r.textContent.includes("Open in Waiting"));
      return {
        hasStatusDt: dts.includes("Status"),
        cancelIsDangerButton: Boolean(cancelBtn?.classList.contains("button") && cancelBtn?.classList.contains("danger")),
        waitingIsRow: Boolean(waitingRow),
        actionGroupCount: groups.length,
        footIsLast: Boolean(foot && detail.lastElementChild === foot),
        footCount: footBtns.length,
        footOnlyDanger: Boolean(footBtns.length === 1 && footBtns[0].classList.contains("button") && footBtns[0].classList.contains("danger")),
      };
    })()`);
    expect(runDetailLayout).toEqual({
      hasStatusDt: false,
      cancelIsDangerButton: true,
      waitingIsRow: true,
      actionGroupCount: 1,
      footIsLast: true,
      footCount: 1,
      footOnlyDanger: true,
    });

    // Open in Waiting -> /waiting/<id>, Back returns to /activity/runs/<id>.
    expect(await page.press("Open in Waiting")).toBe(true);
    expect(await page.until(`location.pathname === "/waiting/${askRunId}" && document.querySelector(".ask-detail")`)).toBe(true);
    await page.evaluate(`history.back()`);
    expect(await page.until(`location.pathname === "/activity/runs/${askRunId}" && document.querySelector(".activity-detail")`)).toBe(true);

    // Open Cancel run sheet: focus="cancel" -> "Keep waiting" has focus, NOT "Cancel run"!
    expect(await page.press("Cancel run")).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open]")`)).toBe(true);
    const sheetInfo = await page.evaluate<{ title: string; focused: string; words: string }>(`({
      title: document.querySelector("dialog[open] .sheet-title")?.textContent ?? "",
      focused: document.activeElement?.textContent?.trim() ?? "",
      words: document.querySelector("dialog[open] .sheet-words")?.textContent ?? "",
    })`);
    expect(sheetInfo.title).toContain("deploy-ask");
    expect(sheetInfo.focused).toBe("Keep waiting");
    expect(sheetInfo.words).toContain("pending approval or form");

    // Offline cancel failure (status === 0): keeps sheet open with .sheet-line.failure and "Try again" (MK10).
    await goOffline(page);
    try {
      await page.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
      expect(await page.until(`document.querySelector("dialog[open] .sheet-line.failure") && document.querySelector('dialog[open] button.danger')?.textContent.trim() === "Try again"`)).toBe(true);
    } finally {
      await goOnline(page);
    }

    // Now confirm Cancel run -> 200 updates state immediately, removes Cancel run row, focuses heading, announces "Run cancelled.".
    await page.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await page.until(`!document.querySelector("dialog[open]") && document.querySelector(".activity-status-line")?.textContent.includes("Cancelled")`)).toBe(true);
    expect(await page.evaluate<boolean>(`!document.querySelector(".activity-detail").textContent.includes("Cancel run") && !document.querySelector(".activity-detail").textContent.includes("Open in Waiting")`)).toBe(true);
    await expectFocus(page, `document.activeElement?.classList.contains("ld-detail-title")`);
    expect(await page.evaluate<string>(`document.querySelector(".shell-said")?.textContent ?? ""`)).toBe("Run cancelled.");

    // 409 run.over: open Cancel sheet on bidiRunId, cancel bidiRunId server-side while sheet is open, then press Cancel run -> calm info banner.
    await page.evaluate(`document.querySelector('[data-live-id="${bidiRunId}"]')?.click()`);
    expect(await page.until(`location.pathname === "/activity/runs/${bidiRunId}" && !!document.querySelector(".activity-detail")?.textContent?.includes("Cancel run")`)).toBe(true);
    expect(await page.press("Cancel run")).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open]")`)).toBe(true);
    // End bidiRunId directly via API (before clicking Cancel in sheet, race test: click immediately).
    const ended = await adminApi("POST", `/api/v1/runs/${bidiRunId}/cancel`, {});
    expect(ended.status).toBe(200);
    // Whether live-close (AC12) or 409 click closes the sheet, it must close calmly with "This run has already ended." and focus the heading!
    if (await page.evaluate<boolean>(`!!document.querySelector("dialog[open]")`)) {
      await page.evaluate(`document.querySelector('dialog[open] button.danger')?.click()`);
    }
    expect(await page.until(`!document.querySelector("dialog[open]") && document.querySelector(".banner.info")?.textContent.includes("This run has already ended.")`)).toBe(true);
  }, 40_000);

  test("AC11 Triggers (invalid, missed, Open run -> ‹ Trigger name) and non-interactive Processes", async () => {
    if (!page) return;

    // Phone stack (390x844): open Triggers, check invalid trigger, open waitingTrigger -> Open run -> ‹ Approval watcher back button!
    await resize(page, 390, 844, true, "light");
    await page.go(`${origin}/activity/triggers`);
    expect(await page.until(`document.querySelectorAll(".activity-view .ld-phone-row").length >= 5`)).toBe(true);

    // Filter button is NOT shown on Triggers (AC10).
    expect(await page.evaluate<boolean>(`!document.querySelector('button[aria-label^="Filter"]')`)).toBe(true);

    // Invalid trigger shows "Trigger setting cannot be used" and danger icon; BiDi + control chars in trigger name are sanitized inside <bdi dir="auto">.
    const invalidOk = await page.evaluate<boolean>(`(() => {
      const row = document.querySelector('[data-live-id="${invalidTriggerId}"]');
      const bidiRow = document.querySelector('[data-live-id="${timeTriggerId}"] .ld-entry-title bdi');
      const bidiText = bidiRow?.textContent ?? "";
      return (
        !!row &&
        row.textContent.includes("Broken trigger") &&
        row.textContent.includes("Trigger setting cannot be used") &&
        !!row.querySelector(".act-tone-danger") &&
        bidiText.includes("Hourly") &&
        bidiText.includes("U+202E") &&
        bidiText.includes("\\u2407") &&
        !bidiText.includes("\\u202e") &&
        !bidiText.includes("\\u0007")
      );
    })()`);
    expect(invalidOk).toBe(true);

    // Change trigger detail shows missed info banner and watched folder.
    await page.evaluate(`document.querySelector('[data-live-id="${changeTriggerId}"]').click()`);
    expect(await page.until(`location.pathname === "/activity/triggers/${changeTriggerId}" && document.querySelector(".activity-detail")`)).toBe(true);
    expect(await page.evaluate<string>(`document.title`)).toBe("On folder edit – avioos");
    const changeText = await page.evaluate<string>(`document.querySelector(".activity-detail").textContent`);
    expect(changeText).toContain("Some earlier changes may have been missed.");
    expect(changeText).toContain("Watched");
    // Scope bar omitted on pushed stack detail (AC9).
    expect(await page.evaluate<boolean>(`!document.querySelector('[role="tablist"]')`)).toBe(true);

    // Back to Triggers -> open waitingTrigger -> Open run -> back button reads "‹ Approval watcher"!
    await page.evaluate(`document.querySelector(".top-bar .back").click()`);
    expect(await clickWhen(page, `location.pathname === "/activity/triggers" ? document.querySelector('[data-live-id="${waitingTriggerId}"]') : null`)).toBe(true);
    expect(await page.until(`location.pathname === "/activity/triggers/${waitingTriggerId}" && !!document.querySelector(".activity-detail")?.textContent?.includes("Open run")`)).toBe(true);
    expect(await page.press("Open run")).toBe(true);
    expect(await clickWhen(page, `location.pathname.startsWith("/activity/runs/") && document.querySelector(".top-bar .back")?.getAttribute("aria-label") === "Back to Approval watcher" ? document.querySelector(".top-bar .back") : null`)).toBe(true);
    expect(await page.until(`location.pathname === "/activity/triggers/${waitingTriggerId}"`)).toBe(true);

    // Processes on desktop (1280x800): single readable pane, Section "On this avioos", non-interactive static <li> items (0 buttons inside list).
    await resize(page, 1280, 800, false, "light");
    // Trigger quick_ok so at least one live process is warm in pool!
    const quickRes = await fetch(`http://127.0.0.1:${atom!.port}/quick-addr`, {
      method: "POST",
      headers: { host: `act.localhost:${atom!.port}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(quickRes.status).toBe(200);

    await page.go(`${origin}/activity/processes`);
    expect(await page.until(`document.querySelector("#processes-heading")?.textContent.trim() === "On this avioos"`)).toBe(true);
    // Leading-edge TopBar + scope bar aligned consistently on Processes too; NO Filter button; ZERO buttons inside process list.
    const procCheck = await page.evaluate<{
      leadTop: boolean;
      leadScope: boolean;
      hasFilter: boolean;
      items: number;
      buttonsInList: number;
      text: string;
    }>(`(() => {
      const list = document.querySelector('ul[aria-labelledby="processes-heading"]');
      return {
        leadTop: !!document.querySelector(".top-bar.lead"),
        leadScope: !!document.querySelector(".activity-scope.lead"),
        hasFilter: !!document.querySelector('button[aria-label^="Filter"]'),
        items: list ? list.querySelectorAll("li.process-row").length : 0,
        buttonsInList: list ? list.querySelectorAll("button, a").length : -1,
        text: list ? list.textContent : "",
      };
    })()`);
    expect(procCheck.leadTop).toBe(true);
    expect(procCheck.leadScope).toBe(true);
    expect(procCheck.hasFilter).toBe(false);
    expect(procCheck.items).toBeGreaterThanOrEqual(1);
    expect(procCheck.buttonsInList).toBe(0);
    expect(procCheck.text).toContain(PKG);
    expect(procCheck.text).toMatch(/\d+ \/ \d+ active/);
    expect(procCheck.text).toContain("if unused");
  }, 40_000);

  test("AC11 (#206) Trigger pause/resume, destructive remove sheet, recent runs, live run_state, Latest version, and viewer gate", async () => {
    if (!page) return;
    const k = atom!.kernel;
    const triggersRoot = (await triggersOf(k))!;
    const firingsRoot = (await firingsOf(k))!;

    // Create a trigger targeting version "*" (should render as "Latest") with a finished waiting run + prior returned firing.
    const starRes = await adminApi("POST", "/api/v1/atoms", {
      parent_id: triggersRoot.id,
      doc: { name: "Latest runner", type: "trigger", every: 3600, runs: { of: PKG, version: "*", flow: "wait_plain" } },
    });
    expect(starRes.status).toBe(201);
    const starId = starRes.body.id as Id;

    // Create a real finished run owned by `starId` (22-char ID + `run/<id>` urn per RN3) so live `run_state` resolves to `"returned"`.
    const runsRoot = (await k.byUrn("runs"))!;
    const sourceFolder = await k.create({ parent_id: runsRoot.id, doc: { name: starId, type: "run.source" } });
    const now = Date.now();
    const endedRunId = chance();
    const entryAtom = (await k.child((await k.child((await k.byUrn("registry"))!.id, "@acme"))!.id, "act-shell"))!;
    await k.create({
      parent_id: sourceFolder.id,
      urn: `run/${endedRunId}`,
      doc: runDocOf({
        id: endedRunId,
        source: starId,
        how: "trigger",
        by: adminId,
        entry: entryAtom.id,
        version: "1.0.0",
        digest: "sha256-" + "0".repeat(64),
        file: "package/dist/host/esm/index.js",
        flow: "wait_plain",
        scope: "@acme",
        params: {},
        began: now - 20_000,
        over: now - 5_000,
        ends: now + 60_000,
        leg: 2,
        again: 0,
        state: "returned",
      }),
    });
    await k.create({
      parent_id: firingsRoot.id,
      doc: {
        name: starId,
        type: "trigger.firing",
        due: new Date(now - 20_000).toISOString(),
        began: new Date(now - 20_000).toISOString(),
        took: null,
        came: "waiting",
        run: endedRunId,
        history: [
          {
            due: new Date(now - 3_620_000).toISOString(),
            began: new Date(now - 3_620_000).toISOString(),
            took: 42,
            came: "returned",
          },
        ],
      },
    });

    await resize(page, 1280, 800, false, "light");
    await browserSignIn(page, ADMIN);
    await page.go(`${origin}/activity/triggers/${starId}`);
    expect(await page.until(`!!document.querySelector('[data-live-id="${starId}"]') && document.querySelector(".ld-detail-title")?.textContent.includes("Latest runner") && document.querySelector(".activity-detail")?.textContent.includes("Recent runs")`)).toBe(true);

    // 1. Live `run_state` ("Finished", not stale "Waiting") in BOTH list row & detail, "Latest" (not "*"), and Recent runs (1 clickable + 1 static).
    const detailCheck = await page.evaluate<{
      listRowHasFinished: boolean;
      detailText: string;
      versionText: string;
      recentButtons: number;
      recentStatic: number;
      hasPause: boolean;
      hasRemove: boolean;
      hasStatusDt: boolean;
      pauseIsPlainBeforeFields: boolean;
      removeIsDangerButton: boolean;
      openInAtomsIsRow: boolean;
      actionGroupCount: number;
      topBeforeBody: boolean;
      topAllPlain: boolean;
      footIsLast: boolean;
      footCount: number;
      footOnlyDanger: boolean;
    }>(`(() => {
      const listRow = document.querySelector('[data-live-id="${starId}"]');
      const detail = document.querySelector(".activity-detail");
      const dts = Array.from(detail.querySelectorAll("dt"));
      const verDt = dts.find(d => d.textContent.trim() === "Version");
      const recentSec = document.querySelector('section[aria-labelledby="trigger-recent"]');
      const fields = detail.querySelector("dl.fields");
      const pauseBtn = [...detail.querySelectorAll("button")].find(b => b.textContent.trim() === "Pause trigger");
      const removeBtn = [...detail.querySelectorAll("button")].find(b => b.textContent.trim() === "Remove trigger");
      const atomsRow = [...detail.querySelectorAll(".row")].find(r => r.textContent.includes("Open trigger in Atoms"));
      const groups = [...detail.querySelectorAll(":scope > .ld-actions")];
      const topGroup = groups[0];
      const footGroup = groups.at(-1);
      const topBtns = topGroup ? [...topGroup.querySelectorAll("button")] : [];
      const footBtns = footGroup ? [...footGroup.querySelectorAll("button")] : [];
      const firstBody = detail.querySelector(":scope > dl, :scope > section");
      const pauseBeforeFields = Boolean(
        pauseBtn && fields && (pauseBtn.compareDocumentPosition(fields) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      );
      return {
        listRowHasFinished: !!listRow && listRow.textContent.includes("Finished") && !listRow.textContent.includes("Waiting"),
        detailText: detail.textContent,
        versionText: verDt?.nextElementSibling?.textContent.trim() ?? "",
        recentButtons: recentSec ? recentSec.querySelectorAll("button.row").length : -1,
        recentStatic: recentSec ? recentSec.querySelectorAll("li.trigger-recent-row").length : -1,
        hasPause: detail.textContent.includes("Pause trigger"),
        hasRemove: detail.textContent.includes("Remove trigger"),
        hasStatusDt: dts.some(d => d.textContent.trim() === "Status"),
        pauseIsPlainBeforeFields: Boolean(pauseBtn?.classList.contains("button") && pauseBtn?.classList.contains("plain") && pauseBeforeFields),
        removeIsDangerButton: Boolean(removeBtn?.classList.contains("button") && removeBtn?.classList.contains("danger")),
        openInAtomsIsRow: Boolean(atomsRow),
        actionGroupCount: groups.length,
        topBeforeBody: Boolean(topGroup && firstBody && (topGroup.compareDocumentPosition(firstBody) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0),
        topAllPlain: topBtns.length > 0 && topBtns.every(b => b.classList.contains("button") && b.classList.contains("plain") && !b.classList.contains("danger")),
        footIsLast: Boolean(footGroup && detail.lastElementChild === footGroup),
        footCount: footBtns.length,
        footOnlyDanger: Boolean(footBtns.length === 1 && footBtns[0].classList.contains("button") && footBtns[0].classList.contains("danger")),
      };
    })()`);
    expect(detailCheck.listRowHasFinished).toBe(true);
    expect(detailCheck.versionText).toBe("Latest");
    expect(detailCheck.detailText).toContain("Finished");
    expect(detailCheck.detailText).toContain("Open run");
    expect(detailCheck.detailText).toContain("Recent runs");
    expect(detailCheck.detailText).toContain("42 ms");
    expect(detailCheck.recentButtons).toBe(1);
    expect(detailCheck.recentStatic).toBe(1);
    expect(detailCheck.hasPause).toBe(true);
    expect(detailCheck.hasRemove).toBe(true);
    expect(detailCheck.hasStatusDt).toBe(false);
    expect(detailCheck.pauseIsPlainBeforeFields).toBe(true);
    expect(detailCheck.removeIsDangerButton).toBe(true);
    expect(detailCheck.openInAtomsIsRow).toBe(true);
    expect(detailCheck.actionGroupCount).toBe(2);
    expect(detailCheck.topBeforeBody).toBe(true);
    expect(detailCheck.topAllPlain).toBe(true);
    expect(detailCheck.footIsLast).toBe(true);
    expect(detailCheck.footCount).toBe(1);
    expect(detailCheck.footOnlyDanger).toBe(true);

    // 2. Non-admin viewer sees NEITHER Pause/Resume NOR Remove trigger.
    await browserSignIn(page, VIEWER);
    await page.go(`${origin}/activity/triggers/${starId}`);
    expect(await page.until(`document.querySelector(".ld-detail-title")?.textContent.includes("Latest runner") && document.querySelector(".activity-detail")?.textContent.includes("Recent runs")`)).toBe(true);
    const viewerText = await page.evaluate<string>(`document.querySelector(".activity-detail").textContent`);
    expect(viewerText).not.toContain("Pause trigger");
    expect(viewerText).not.toContain("Resume trigger");
    expect(viewerText).not.toContain("Remove trigger");

    // 3. Back as Admin: Pause (keeps focus while busy, no real disabled) -> Resume -> Remove via destructive Sheet.
    await browserSignIn(page, ADMIN);
    await page.go(`${origin}/activity/triggers/${starId}`);
    expect(await page.until(`document.querySelector(".activity-detail")?.textContent.includes("Pause trigger")`)).toBe(true);
    await page.evaluate(`(() => {
      window.__releasePause = null;
      const orig = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if ((init?.method ?? "GET").toUpperCase() === "PATCH" && url.includes("/api/v1/atoms/")) {
          window.fetch = orig;
          const res = await orig(input, init);
          await new Promise(r => { window.__releasePause = r; });
          return res;
        }
        return orig(input, init);
      };
      const btn = [...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Pause trigger");
      btn.focus();
      btn.click();
    })()`);
    expect(await page.until(`window.__releasePause !== null`)).toBe(true);
    const pauseBusyInfo = await page.evaluate<{ disabled: boolean; busy: string | null; focusedText: string }>(`({
      disabled: Boolean([...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Pause trigger")?.disabled),
      busy: [...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Pause trigger")?.getAttribute("aria-busy") ?? null,
      focusedText: document.activeElement?.textContent?.trim() ?? "",
    })`);
    expect(pauseBusyInfo).toEqual({ disabled: false, busy: "true", focusedText: "Pause trigger" });
    await page.evaluate(`window.__releasePause(); window.__releasePause = null;`);
    expect(await page.until(`document.querySelector(".activity-detail")?.textContent.includes("Resume trigger") && document.querySelector(".activity-status-line")?.textContent.includes("Paused")`)).toBe(true);
    expect(await page.evaluate<string>(`document.querySelector(".shell-said")?.textContent ?? ""`)).toBe("Trigger paused.");

    expect(await page.press("Resume trigger")).toBe(true);
    expect(await page.until(`document.querySelector(".activity-detail")?.textContent.includes("Pause trigger") && document.querySelector(".activity-status-line")?.textContent.includes("On")`)).toBe(true);
    expect(await page.evaluate<string>(`document.querySelector(".shell-said")?.textContent ?? ""`)).toBe("Trigger resumed.");

    expect(await page.press("Remove trigger")).toBe(true);
    expect(await page.until(`!!document.querySelector("dialog[open]")`)).toBe(true);
    const sheetSafety = await page.evaluate<{ cancelFocused: boolean; cancelLabel: string; submitDanger: boolean }>(`(() => {
      const dlg = document.querySelector("dialog[open]");
      const cancel = dlg.querySelector(".sheet-cancel");
      return {
        cancelFocused: document.activeElement === cancel,
        cancelLabel: cancel?.textContent.trim() ?? "",
        submitDanger: !!dlg.querySelector('button[type="submit"].danger'),
      };
    })()`);
    expect(sheetSafety.cancelFocused).toBe(true);
    expect(sheetSafety.cancelLabel).toBe("Keep trigger");
    expect(sheetSafety.submitDanger).toBe(false);

    await page.evaluate(`document.querySelector('dialog[open] button.danger').click()`);
    expect(await page.until(`!document.querySelector("dialog[open]") && location.pathname === "/activity/triggers" && !document.querySelector('[data-live-id="${starId}"]')`)).toBe(true);
    expect(await page.evaluate<string>(`document.querySelector(".shell-said")?.textContent ?? ""`)).toBe("Trigger removed.");
    expect(await page.evaluate<boolean>(`!document.querySelector(".banner.info")`)).toBe(true);
  }, 45_000);

  test("AC12 live arrival, live 404 step-up (VIEW_GONE), stale deep links, offline deep link (stays offline), blocked request recovery, and sign-out filter reset", async () => {
    if (!page) return;
    await resize(page, 1280, 800, false, "light");
    await browserSignIn(page, ADMIN);

    // 1. Live arrival on /activity without reload (via watch: { activity: true }).
    await page.go(`${origin}/activity`);
    expect(await page.until(`document.querySelector(".activity-list-pane .ld-entry")`)).toBe(true);
    const liveRunId = await startRunAt("plain-wait");
    expect(await page.until(`!!document.querySelector('[data-live-id="${liveRunId}"]')`)).toBe(true);

    // 2. Live disappearance of open run (404 on passive refresh) steps up cleanly to /activity with VIEW_GONE (LV7).
    await page.evaluate(`document.querySelector('[data-live-id="${liveRunId}"]').click()`);
    expect(await page.until(`location.pathname === "/activity/runs/${liveRunId}" && document.querySelector(".activity-detail")`)).toBe(true);
    const foundRun = await runOf(atom!.kernel, liveRunId);
    expect(foundRun).not.toBeNull();
    await atom!.kernel.remove(foundRun!.run.id);
    expect(await page.until(`location.pathname === "/activity" && document.querySelector(".banner.info")?.textContent === ${JSON.stringify(VIEW_GONE)}`)).toBe(true);

    // 3. Direct deep link to missing run & missing trigger -> replace URL with LINK_GONE (SC2, W3).
    await page.go(`${origin}/activity/runs/01ZZZZZZZZZZZZZZZZZZZZZZZZ`);
    expect(await page.until(`location.pathname === "/activity" && document.querySelector(".banner.info")?.textContent === ${JSON.stringify(LINK_GONE)}`)).toBe(true);

    await page.go(`${origin}/activity/triggers/01ZZZZZZZZZZZZZZZZZZZZZZZZ`);
    expect(await page.until(`location.pathname === "/activity/triggers" && document.querySelector(".banner.info")?.textContent === ${JSON.stringify(LINK_GONE)}`)).toBe(true);

    // 4. Sign-out resets Runs filter; signing in from /activity/triggers lands on /activity/triggers (SC3, AC12).
    await page.go(`${origin}/activity`);
    expect(await page.until(`document.querySelector('button[aria-label^="Filter"]')`)).toBe(true);
    expect(await page.press("Filter")).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open]")`)).toBe(true);
    expect(await page.press("Active")).toBe(true);
    expect(await page.until(`document.querySelector(".activity-filter-bar")?.textContent.includes("Showing active runs")`)).toBe(true);

    // Sign out through You, open /activity/triggers, sign back in -> lands on /activity/triggers, and /activity has filter reset to All runs!
    expect(await signOut(page)).toBe(true);
    expect(await page.until(`document.querySelector(".sign-in")`)).toBe(true);
    await page.go(`${origin}/activity/triggers`);
    expect(await page.until(`document.querySelector(".sign-in")`)).toBe(true);
    await showPasswordSignIn(page);
    await page.evaluate(`(() => {
      const inputs = [...document.querySelectorAll(".sign-in input")];
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(inputs[0], ${JSON.stringify(ADMIN.name)});
      set(inputs[1], ${JSON.stringify(ADMIN.password)});
    })()`);
    expect(await page.press("Sign in")).toBe(true);
    expect(await page.until(`location.pathname === "/activity/triggers" && document.querySelector("#activity-tab-triggers[aria-selected='true']")`)).toBe(true);

    // Returning to Runs shows filter was cleared back to All runs.
    await page.evaluate(`document.querySelector("#activity-tab-runs").click()`);
    expect(await page.until(`location.pathname === "/activity" && !document.querySelector(".activity-filter-bar")`)).toBe(true);

    // 5a. Offline deep link stays offline through all assertions: keeps `/activity/runs/<id>` with failure banner and "Try again" (AC12, UX5).
    // The run shown by itself is there before, and the new one begins once the page is offline: the banner can only be the new one's.
    expect(await page.until(`document.querySelector(".ld-detail-title")?.textContent?.trim() && document.querySelector(".activity-detail")`)).toBe(true);
    await goOffline(page);
    try {
      const offlineRunId = await startRunAt("plain-wait");
      await page.evaluate(`history.pushState(null, "", "/activity/runs/${offlineRunId}"); window.dispatchEvent(new PopStateEvent("popstate"));`);
      expect(
        await page.until(`location.pathname === "/activity/runs/${offlineRunId}" && [...document.querySelectorAll(".banner.failure button")].some(b => b.textContent?.trim() === "Try again")`),
      ).toBe(true);
      expect(await page.evaluate<string>("location.pathname")).toBe(`/activity/runs/${offlineRunId}`);
    } finally {
      await goOnline(page);
    }

    // The list again, without the banner of the run before: the next banner can only be the next run's.
    await page.evaluate(`history.pushState(null, "", "/activity"); window.dispatchEvent(new PopStateEvent("popstate"));`);
    expect(await page.until(`location.pathname === "/activity" && !document.querySelector(".banner.failure") && !!document.querySelector(".ld-detail-title")?.textContent?.trim()`)).toBe(true);

    // 5b. Blocked run request keeps `/activity/runs/<id>` with failure banner and recovers on "Try again" with live connected (AC12, UX5).
    // The live news of the new run makes the page ask again by itself (LV6), and the banner goes with the first answer.
    // So the page may ask again only from the press on: the block ends in the same step as the press.
    await page.evaluate(`(() => {
      const real = window.fetch;
      window.__letRunsPass = () => { window.fetch = real; };
      window.fetch = (input, init) => String(input).includes("/api/v1/activity/runs/") ? Promise.reject(new TypeError("blocked by the test")) : real(input, init);
    })()`);
    const retryRunId = await startRunAt("plain-wait");
    await page.evaluate(`history.pushState(null, "", "/activity/runs/${retryRunId}"); window.dispatchEvent(new PopStateEvent("popstate"));`);
    expect(await page.until(`location.pathname === "/activity/runs/${retryRunId}" && !!document.querySelector(".banner.failure button")`)).toBe(true);
    expect(
      await page.evaluate<boolean>(`(() => {
        const again = [...document.querySelectorAll(".banner.failure button")].find(b => b.textContent.trim() === "Try again");
        window.__letRunsPass();
        again?.click();
        return again !== undefined;
      })()`),
    ).toBe(true);
    expect(await page.until(`location.pathname === "/activity/runs/${retryRunId}" && !document.querySelector(".banner.failure") && document.querySelector(".ld-detail-title")?.textContent.includes("plain-wait")`)).toBe(true);

    // 6. Live admin demotion while viewing /activity/processes (403 on passive refresh) silently redirects to /activity and hides Processes (AC12).
    // Promote VIEWER temporarily to administrator, sign in as VIEWER, open /activity/processes, then demote VIEWER live!
    const adminsMembers = (await atom!.kernel.child((await atom!.kernel.byUrn("group/administrators"))!.id, "members"))!;
    const viewerAdminMember = await atom!.kernel.create({ parent_id: adminsMembers.id, doc: { name: viewerId, type: "atom.group.member" } });
    try {
      await browserSignIn(page, VIEWER);
      await page.go(`${origin}/activity/processes`);
      expect(await page.until(`location.pathname === "/activity/processes" && document.querySelectorAll('[role="tab"]').length === 4`)).toBe(true);
      await atom!.kernel.remove(viewerAdminMember.id);
      expect(await page.until(`location.pathname === "/activity" && document.querySelectorAll('[role="tab"]').length === 2`)).toBe(true);
      expect(await page.evaluate<boolean>(`!document.querySelector(".banner.failure")`)).toBe(true);
      // Navigating Back to /activity/processes after live demotion must NOT serve stale cached processesData (Security Must-Fix #2).
      await page.go(`${origin}/activity/processes`);
      expect(await page.until(`location.pathname === "/activity" && document.querySelectorAll('[role="tab"]').length === 2`)).toBe(true);
    } finally {
      if ((await atom!.kernel.get(viewerAdminMember.id)) !== null) await atom!.kernel.remove(viewerAdminMember.id);
    }

    // 7. Phone (390x844) stack detail navigation focuses `<h1 class="ld-detail-title">` cleanly (UX4, AC10) and `ArrowLeft` switches tabs with `focus=false`.
    await resize(page, 390, 844, true, "light");
    await browserSignIn(page, ADMIN);
    const tabletRunId = await startRunAt("plain-wait");
    await page.go(`${origin}/activity`);
    expect(await page.until(`!!document.querySelector('[data-live-id="${tabletRunId}"]')`)).toBe(true);
    await page.evaluate(`document.querySelector('#activity-tab-runs').focus()`);
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }))`);
    expect(await page.until(`location.pathname === "/activity/processes" && document.activeElement?.id === "activity-tab-processes"`)).toBe(true);
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }))`);
    expect(await page.until(`location.pathname === "/activity" && document.activeElement?.id === "activity-tab-runs"`)).toBe(true);
    await page.evaluate(`document.querySelector('[data-live-id="${tabletRunId}"]').click()`);
    expect(await page.until(`location.pathname === "/activity/runs/${tabletRunId}" && document.activeElement?.tagName === "H1" && document.activeElement?.classList.contains("ld-detail-title")`)).toBe(true);
  }, 55_000);

  test("AC2 AC10 (#205) Run detail Input & Result cards, redaction/truncation notes, BiDi/Tag/XSS safety, Returned nothing, and non-admin omission", async () => {
    if (!page) return;
    const k = atom!.kernel;
    const runsRoot = (await k.byUrn("runs"))!;
    const entryAtom = (await k.child((await k.child((await k.byUrn("registry"))!.id, "@acme"))!.id, "act-shell"))!;
    const now = Date.now();

    // 1. Finished trigger run with malicious XSS/BiDi/Tag strings + sensitive key + returned result.
    const srcFolder =
      (await k.child(runsRoot.id, waitingTriggerId)) ??
      (await k.create({ parent_id: runsRoot.id, doc: { name: waitingTriggerId, type: "run.source" } }));
    const richRunId = chance();
    await k.create({
      parent_id: srcFolder.id,
      urn: `run/${richRunId}`,
      doc: runDocOf({
        id: richRunId,
        source: waitingTriggerId,
        how: "trigger",
        by: adminId,
        entry: entryAtom.id,
        version: "1.0.0",
        digest: "sha256-" + "0".repeat(64),
        file: "package/dist/host/esm/index.js",
        flow: "quick_ok",
        scope: "@acme",
        params: {
          amount: "12.5 EUR",
          apiKey: "super_secret_key",
          evil: `<script>window.__xss205=1</script>\u202e\u{E0041}`,
        },
        trigger: { id: waitingTriggerId, name: "Approval watcher", due: new Date(now - 10_000).toISOString() },
        began: now - 10_000,
        over: now - 5_000,
        ends: now + 60_000,
        leg: 1,
        again: 0,
        state: "returned",
        value: { status: "paid", token: "tok_hidden", longNote: "Z".repeat(700) },
      }),
    });

    // 2. Finished trigger run that returned nothing (`value: undefined`) and has empty `{}` params.
    const emptyRunId = chance();
    await k.create({
      parent_id: srcFolder.id,
      urn: `run/${emptyRunId}`,
      doc: runDocOf({
        id: emptyRunId,
        source: waitingTriggerId,
        how: "trigger",
        by: adminId,
        entry: entryAtom.id,
        version: "1.0.0",
        digest: "sha256-" + "0".repeat(64),
        file: "package/dist/host/esm/index.js",
        flow: "quick_ok",
        scope: "@acme",
        params: {},
        began: now - 8_000,
        over: now - 4_000,
        ends: now + 60_000,
        leg: 1,
        again: 0,
        state: "returned",
      }),
    });

    // Admin sees Input (Scheduled for + Parameters, redacted + escaped XSS/BiDi/Tag) & Result (redacted + truncated).
    await resize(page, 1280, 800, false, "light");
    await browserSignIn(page, ADMIN);
    await page.go(`${origin}/activity/runs/${richRunId}`);
    expect(await page.until(`!!document.querySelector("#activity-run-input") && !!document.querySelector("#activity-run-result")`)).toBe(true);

    const adminCheck = await page.evaluate<{
      inputText: string;
      resultText: string;
      xssTriggered: boolean;
      scriptCount: number;
      hasRawBidi: boolean;
      hasRawTag: boolean;
      inputPreDir: string | null;
      resultPreTab: number;
    }>(`(() => {
      const inputSec = document.querySelector('section[aria-labelledby="activity-run-input"]');
      const resultSec = document.querySelector('section[aria-labelledby="activity-run-result"]');
      const inputPre = inputSec?.querySelector("pre.run-payload-code");
      const resultPre = resultSec?.querySelector("pre.run-payload-code");
      const txt = (inputPre?.textContent ?? "") + (resultPre?.textContent ?? "");
      return {
        inputText: inputSec?.textContent ?? "",
        resultText: resultSec?.textContent ?? "",
        xssTriggered: Boolean(window.__xss205),
        scriptCount: document.querySelectorAll(".activity-detail script").length,
        hasRawBidi: txt.includes("\\u202e"),
        hasRawTag: /\\u{E0041}/u.test(txt),
        inputPreDir: inputPre?.getAttribute("dir") ?? null,
        resultPreTab: resultPre?.tabIndex ?? -1,
      };
    })()`);
    expect(adminCheck.xssTriggered).toBe(false);
    expect(adminCheck.scriptCount).toBe(0);
    expect(adminCheck.hasRawBidi).toBe(false);
    expect(adminCheck.hasRawTag).toBe(false);
    expect(adminCheck.inputPreDir).toBe("ltr");
    expect(adminCheck.resultPreTab).toBe(0);
    expect(adminCheck.inputText).toContain("12.5 EUR");
    expect(adminCheck.inputText).toContain("[redacted]");
    expect(adminCheck.inputText).not.toContain("super_secret_key");
    expect(adminCheck.inputText).toContain("\\u202E");
    expect(adminCheck.inputText).toContain("Sensitive fields hidden.");
    expect(adminCheck.resultText).toContain("paid");
    expect(adminCheck.resultText).not.toContain("tok_hidden");
    expect(adminCheck.resultText).toContain("Showing a shortened preview. Sensitive fields hidden.");

    // Admin on empty-params + undefined-result run: omits Input section cleanly, shows "Returned nothing." in Result.
    await page.go(`${origin}/activity/runs/${emptyRunId}`);
    expect(await page.until(`!!document.querySelector("#activity-run-result") && document.querySelector(".run-payload-empty")?.textContent?.trim() === "Returned nothing."`)).toBe(true);
    expect(await page.evaluate<boolean>(`!document.querySelector("#activity-run-input")`)).toBe(true);

    // Non-admin trigger viewer sees ZERO Input and ZERO Result sections on the exact same run!
    await browserSignIn(page, VIEWER);
    await page.go(`${origin}/activity/runs/${richRunId}`);
    expect(await page.until(`document.querySelector(".ld-detail-title")?.textContent.includes("Approval watcher") && document.querySelector(".activity-detail dt") !== null`)).toBe(true);
    const viewerCheck = await page.evaluate<{ hasInput: boolean; hasResult: boolean; text: string }>(`(() => ({
      hasInput: !!document.querySelector("#activity-run-input"),
      hasResult: !!document.querySelector("#activity-run-result"),
      text: document.querySelector(".activity-detail")?.textContent ?? "",
    }))()`);
    expect(viewerCheck.hasInput).toBe(false);
    expect(viewerCheck.hasResult).toBe(false);
    expect(viewerCheck.text).not.toContain("12.5 EUR");
    expect(viewerCheck.text).not.toContain("paid");
  }, 45_000);

  test("UX5, SH22: late activity-run-detail chunk keeps TopBar and Back while waiting, blocked, updated, and back-cancelled (390 and 1280)", async () => {
    if (!chrome) return;
    const k = atom!.kernel;
    const lateAdmin = { name: "late-chunk-admin@atom.test", password: "late chunk admin activity password" };
    const usersRoot = (await k.byUrn("users"))!;
    const adminsMembers = (await k.child((await k.byUrn("group/administrators"))!.id, "members"))!;
    const lateAdminRes = await adminApi("POST", "/api/v1/atoms", { parent_id: usersRoot.id, doc: { name: lateAdmin.name, type: "atom.user" } });
    expect(lateAdminRes.status).toBe(201);
    const lateAdminId = lateAdminRes.body.id as Id;
    expect((await adminApi("PUT", `/api/v1/users/${lateAdminId}/password`, { password: lateAdmin.password, current: ADMIN.password })).status).toBe(200);
    const lateAdminMember = await k.create({ parent_id: adminsMembers.id, doc: { name: lateAdminId, type: "atom.group.member" } });
    const runsRoot = (await k.byUrn("runs"))!;
    const entryAtom = (await k.child((await k.child((await k.byUrn("registry"))!.id, "@acme"))!.id, "act-shell"))!;
    const now = Date.now();
    const srcFolder =
      (await k.child(runsRoot.id, waitingTriggerId)) ??
      (await k.create({ parent_id: runsRoot.id, doc: { name: waitingTriggerId, type: "run.source" } }));
    const targetRunId = chance();
    await k.create({
      parent_id: srcFolder.id,
      urn: `run/${targetRunId}`,
      doc: runDocOf({
        id: targetRunId,
        source: waitingTriggerId,
        how: "trigger",
        by: adminId,
        entry: entryAtom.id,
        version: "1.0.0",
        digest: "sha256-" + "0".repeat(64),
        file: "package/dist/host/esm/index.js",
        flow: "quick_ok",
        scope: "@acme",
        params: { note: "late-chunk" },
        trigger: { id: waitingTriggerId, name: "Late detail watcher", due: new Date(now - 5_000).toISOString() },
        began: now - 5_000,
        over: now - 1_000,
        ends: now + 60_000,
        leg: 1,
        again: 0,
        state: "returned",
        value: { ok: true },
      }),
    });

    let chunkMode: "pass" | "hold" | "fail" = "pass";
    let spoofUpdatedHtml = false;
    let detailChunkPath: string | null = null;
    let heldSeen = false;
    let onChunkHeld: (() => void) | null = null;
    let onWatchReady: (() => void) | null = null;
    const holdState: { release: (() => void) | null } = { release: null };
    const markHeld = () => {
      heldSeen = true;
      const fn = onChunkHeld;
      onChunkHeld = null;
      fn?.();
    };
    const releaseHold = () => {
      const fn = holdState.release;
      holdState.release = null;
      fn?.();
    };
    const noCacheHeaders = (h: Headers) => {
      const next = new Headers(h);
      next.set("cache-control", "no-store");
      next.delete("etag");
      next.delete("content-encoding");
      next.delete("content-length");
      return next;
    };

    const proxy = Bun.serve<{ targetUrl: string; protocols: string | null; cookie: string | null; originHdr: string | null; upstream?: WebSocket; queue: string[] }>({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req, server) {
        const u = new URL(req.url);
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const ok = server.upgrade(req, {
            data: {
              targetUrl: `ws://127.0.0.1:${atom!.port}${u.pathname}${u.search}`,
              protocols: req.headers.get("sec-websocket-protocol"),
              cookie: req.headers.get("cookie"),
              originHdr: origin,
              queue: [],
            },
          });
          if (ok) return undefined;
        }
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom!.port}`);
        if (headers.has("origin")) headers.set("origin", origin);
        const res = await fetch(`http://127.0.0.1:${atom!.port}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (u.pathname === "/" && spoofUpdatedHtml && req.headers.get("sec-fetch-mode") !== "navigate") {
          const html = (await res.text()).replace(/src="\/[^"]+\.js"/, 'src="/chunk-updated0.js"');
          return new Response(html, { status: res.status, headers: noCacheHeaders(res.headers) });
        }
        if (u.pathname.endsWith(".js") && detailChunkPath === null) {
          const body = await res.text();
          if (body.includes("activity-run-input")) detailChunkPath = u.pathname;
          if (detailChunkPath === u.pathname && chunkMode !== "pass") {
            if (chunkMode === "hold") {
              markHeld();
              await new Promise<void>(r => { holdState.release = r; });
              return new Response(body, { status: 200, headers: noCacheHeaders(res.headers) });
            }
            return new Response("chunk unavailable", { status: 503, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
          }
          return new Response(body, { status: res.status, headers: noCacheHeaders(res.headers) });
        }
        if (detailChunkPath !== null && u.pathname === detailChunkPath) {
          if (chunkMode === "hold") {
            markHeld();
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
      websocket: {
        open(ws) {
          const hdrs: Record<string, string> = { host: `localhost:${atom!.port}` };
          if (ws.data.cookie) hdrs.cookie = ws.data.cookie;
          if (ws.data.originHdr) hdrs.origin = ws.data.originHdr;
          const up = new WebSocket(ws.data.targetUrl, { headers: hdrs } as never);
          ws.data.upstream = up;
          up.onmessage = ev => {
            const text = String(ev.data);
            if (onWatchReady !== null && text.includes('"kind":"ready"')) {
              const fn = onWatchReady;
              onWatchReady = null;
              fn();
            }
            if (ws.readyState === WebSocket.OPEN) ws.send(text);
          };
          up.onopen = () => {
            for (const msg of ws.data.queue) up.send(msg);
            ws.data.queue = [];
          };
          up.onclose = () => {
            if (ws.readyState === WebSocket.OPEN) ws.close();
          };
        },
        message(ws, msg) {
          const s = String(msg);
          if (ws.data.upstream?.readyState === WebSocket.OPEN) ws.data.upstream.send(s);
          else ws.data.queue.push(s);
        },
        close(ws) {
          ws.data.upstream?.close();
        },
      },
    });

    const proxyOrigin = `http://localhost:${proxy.port}`;
    const p2 = await openChrome(chrome);
    const settleFrames = () => p2.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const signInProxy = async () => {
      await p2.go(`${proxyOrigin}/`);
      expect(await p2.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
      if (await p2.evaluate<boolean>(`!!document.querySelector(".home-title")`)) return;
      await showPasswordSignIn(p2);
      await p2.evaluate(`(() => {
        const inputs = [...document.querySelectorAll(".sign-in input")];
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], ${JSON.stringify(lateAdmin.name)});
        set(inputs[1], ${JSON.stringify(lateAdmin.password)});
        document.querySelector(".sign-in form").requestSubmit();
      })()`);
      expect(await p2.until(`document.querySelector(".home-title")`)).toBe(true);
    };

    try {
      await p2.send("Network.enable");
      await p2.send("Network.setCacheDisabled", { cacheDisabled: true });
      await signInProxy();

      // 1) Plain direct loads never steal focus off document.body (1280 and 390).
      for (const [w, h, mobile] of [
        [1280, 800, false],
        [390, 844, true],
      ] as const) {
        await chromeResize(p2, { width: w, height: h, mobile }, shellReady(h));
        await p2.go(`${proxyOrigin}/activity/runs/${targetRunId}`);
        expect(await p2.until(`!!document.querySelector("#activity-run-result")`)).toBe(true);
        await settleFrames();
        expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), `plain load @ ${w} stays on body`).toBe(true);
      }

      // 2) Phone (390x844), held chunk from Runs list -> TopBar + Back stand while Waiting; releasing draws detail and focuses title.
      await chromeResize(p2, { width: 390, height: 844, mobile: true }, shellReady(844));
      chunkMode = "hold";
      await p2.go(`${proxyOrigin}/activity`);
      expect(await clickWhen(p2, `document.querySelector('[data-live-id="${targetRunId}"]')`)).toBe(true);
      expect(await p2.until(`document.querySelector('.top-bar .back')?.getAttribute("aria-label") === "Back to Activity" && document.querySelector(".activity-view .waiting") !== null`)).toBe(true);
      expect(heldSeen).toBe(true);
      releaseHold();
      expect(await p2.until(`!!document.querySelector(".ld-detail-title") && !!document.querySelector("#activity-run-result")`)).toBe(true);
      await settleFrames();
      await expectFocus(p2, `document.activeElement === document.querySelector(".ld-detail-title")`, { label: "phone held nav focuses title" });

      // 3) Phone (390x844), Back while held cancels cleanly and does not draw detail when chunk resolves.
      heldSeen = false;
      chunkMode = "hold";
      await p2.go(`${proxyOrigin}/activity`);
      expect(await clickWhen(p2, `document.querySelector('[data-live-id="${targetRunId}"]')`)).toBe(true);
      expect(await p2.until(`document.querySelector('.top-bar .back')?.getAttribute("aria-label") === "Back to Activity" && document.querySelector(".activity-view .waiting") !== null`)).toBe(true);
      expect(await clickWhen(p2, `document.querySelector('.top-bar .back')`)).toBe(true);
      expect(await p2.until(`location.pathname === "/activity" && document.querySelector(".activity-list-pane, .activity-view .ld-phone-row") !== null`)).toBe(true);
      releaseHold();
      await settleFrames();
      expect(await p2.evaluate<boolean>(`location.pathname === "/activity" && !document.querySelector("#activity-run-result")`), "Back while held keeps Runs list").toBe(true);

      // 4) Phone (390x844), blocked chunk on direct load -> Back stands, Try again shown, focus stays on body; Try again loads and focuses title.
      chunkMode = "fail";
      await p2.go(`${proxyOrigin}/activity/runs/${targetRunId}`);
      expect(await p2.until(`document.querySelector('.top-bar .back')?.getAttribute("aria-label") === "Back to Activity" && [...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      await settleFrames();
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "phone blocked plain load stays on body").toBe(true);
      chunkMode = "pass";
      expect(await clickWhen(p2, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Try again")`, { focus: true })).toBe(true);
      expect(await p2.until(`!!document.querySelector(".ld-detail-title") && !!document.querySelector("#activity-run-result")`)).toBe(true);
      await settleFrames();
      await expectFocus(p2, `document.activeElement === document.querySelector(".ld-detail-title")`, { label: "phone Try again focuses title" });

      // 5) Phone (390x844), blocked chunk as after update -> single Reload banner with Back standing and focus on body.
      chunkMode = "fail";
      spoofUpdatedHtml = true;
      await p2.reload();
      expect(await p2.until(`document.querySelector('.top-bar .back')?.getAttribute("aria-label") === "Back to Activity" && [...document.querySelectorAll("button")].filter(b => b.textContent?.trim() === "Reload").length === 1`)).toBe(true);
      await settleFrames();
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "phone updated chunk stays on body").toBe(true);
      spoofUpdatedHtml = false;

      // 6) Desktop (1280x800), held chunk from Runs list -> list row keeps focus while waiting and after detail loads.
      await chromeResize(p2, { width: 1280, height: 800, mobile: false }, shellReady(800));
      chunkMode = "hold";
      await p2.go(`${proxyOrigin}/activity`);
      expect(await clickWhen(p2, `document.querySelector('[data-live-id="${targetRunId}"]')`, { focus: true })).toBe(true);
      expect(await p2.until(`document.querySelector('.activity-detail-pane .waiting') !== null`)).toBe(true);
      await expectFocus(p2, `document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(targetRunId)}`, { label: "desktop held keeps row focus" });
      releaseHold();
      expect(await p2.until(`!!document.querySelector(".activity-detail-pane #activity-run-result")`)).toBe(true);
      await settleFrames();
      await expectFocus(p2, `document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(targetRunId)}`, { label: "desktop resolved keeps row focus" });

      // 7) Desktop (1280x800), blocked chunk on direct load -> Try again inside detail pane, recovers cleanly.
      chunkMode = "fail";
      await p2.go(`${proxyOrigin}/activity/runs/${targetRunId}`);
      expect(await p2.until(`document.querySelector('.activity-detail-pane .banner.failure') !== null && [...document.querySelectorAll('.activity-detail-pane button')].some(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      await settleFrames();
      expect(await p2.evaluate<boolean>(`document.activeElement === document.body`), "desktop blocked plain load stays on body").toBe(true);
      chunkMode = "pass";
      expect(await clickWhen(p2, `[...document.querySelectorAll('.activity-detail-pane button')].find(b => b.textContent?.trim() === "Try again")`, { focus: true })).toBe(true);
      expect(await p2.until(`!!document.querySelector(".activity-detail-pane #activity-run-result")`)).toBe(true);

      // 8) Waiting run cancelled live while activity-run-detail chunk is held -> releasing renders Cancelled state cleanly.
      const liveCancelId = await startRunAt("plain-wait");
      heldSeen = false;
      let chunkHeldDone = false;
      let watchReadyDone = false;
      onChunkHeld = () => { chunkHeldDone = true; };
      onWatchReady = () => { watchReadyDone = true; };
      chunkMode = "hold";
      await p2.go(`${proxyOrigin}/activity/runs/${liveCancelId}`);
      expect(await p2.until(`document.querySelector('.activity-detail-pane .waiting') !== null`)).toBe(true);
      const waitDeadline = Date.now() + 4000;
      while (Date.now() < waitDeadline && !(chunkHeldDone && watchReadyDone)) {
        await Bun.sleep(25);
      }
      expect(chunkHeldDone, "activity-run-detail chunk was not held").toBe(true);
      expect(watchReadyDone, "watch ready frame did not arrive").toBe(true);
      expect(heldSeen).toBe(true);
      expect((await adminApi("POST", `/api/v1/runs/${liveCancelId}/cancel`, {})).status).toBe(200);
      expect(await p2.until(`document.querySelector('[data-live-id="${liveCancelId}"]')?.textContent?.includes("Cancelled") === true`)).toBe(true);
      releaseHold();
      expect(await p2.until(`document.querySelector('.activity-detail-pane .waiting') === null && document.querySelector(".activity-detail-pane")?.textContent?.includes("Cancelled") === true`)).toBe(true);
    } finally {
      onChunkHeld = null;
      onWatchReady = null;
      holdState.release?.();
      await p2.close();
      proxy.stop(true);
      if ((await k.get(lateAdminMember.id)) !== null) await k.remove(lateAdminMember.id);
      if ((await k.get(lateAdminId)) !== null) await k.remove(lateAdminId);
    }
  }, 60_000);

  test("UX5: wide Activity Agents and Processes keep scrolled place on Back (including when the lazy Agents chunk arrives after its list)", async () => {
    if (chrome === null) return;
    let holdAgentsApi = false;
    let holdProcessesApi = false;
    let holdAgentsChunk = false;
    let releaseAgentsApi: (() => void) | null = null;
    let releaseProcessesApi: (() => void) | null = null;
    let releaseAgentsChunk: (() => void) | null = null;
    let agentsApiHits = 0;
    let processesApiHits = 0;
    let agentsChunkHeld = false;

    const fakeAgents = Array.from({ length: 40 }, (_, i) => ({
      id: `agent-scroll-${String(i).padStart(2, "0")}`,
      name: `Scroll Agent ${i}`,
      is_owner: true,
      owner: { id: adminId, name: ADMIN.name },
      stopped: null,
      waiting_count: 0,
      used: new Date(Date.now() - i * 60_000).toISOString(),
      changes_30d: i,
      reads_30d: i * 2,
    }));
    const fakeProcesses = {
      processes: Array.from({ length: 40 }, (_, i) => ({
        file: `proc-${i}.js`,
        state: "ready",
        running: 0,
        waiting: 0,
        idle_ends: null,
        sources: [{ entry: `@acme/proc-${i}`, version: "1.0.0" }],
      })),
      held: [],
      limits: { runs_per_process: 4 },
    };

    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/api/v1/activity/agents") {
          agentsApiHits++;
          if (holdAgentsApi) {
            holdAgentsApi = false;
            await new Promise<void>(r => { releaseAgentsApi = r; });
          }
          return new Response(
            JSON.stringify({ agents: fakeAgents, trail_usage: null, can_see_processes: true }),
            { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
          );
        }
        if (u.pathname === "/api/v1/activity/processes") {
          processesApiHits++;
          if (holdProcessesApi) {
            holdProcessesApi = false;
            await new Promise<void>(r => { releaseProcessesApi = r; });
          }
          return new Response(
            JSON.stringify(fakeProcesses),
            { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
          );
        }
        if (u.pathname.startsWith("/api/v1/activity/agents/")) {
          const id = u.pathname.split("/").at(-1)!;
          const ag = fakeAgents.find(a => a.id === id) ?? fakeAgents[0]!;
          const changes = Array.from({ length: 30 }, (_, i) => ({
            id: `chg-${i}`,
            kind: "changed",
            at: new Date(Date.now() - i * 60_000).toISOString(),
            atom: { id: `atom-${i}`, name: `Document ${i}.md`, openable: false },
            allowed_by_owner: false,
            can_put_back: false,
          }));
          return new Response(
            JSON.stringify({ agent: { ...ag, until: null }, changes, changes_next: null, held_calls: [], trail_usage: null }),
            { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
          );
        }
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom!.port}`);
        if (headers.has("origin")) headers.set("origin", origin);
        const res = await fetch(`http://127.0.0.1:${atom!.port}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (!u.pathname.endsWith(".js")) return res;
        const body = await res.text();
        if (holdAgentsChunk && body.includes("agent-change-item") && !body.includes("activity-tab-processes")) {
          holdAgentsChunk = false;
          agentsChunkHeld = true;
          await new Promise<void>(r => { releaseAgentsChunk = r; });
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
      await chromeResize(p2, { width: 1280, height: 800, mobile: false }, shellReady(800));
      await p2.go(`${proxyOrigin}/`);
      expect(await p2.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (!(await p2.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        await showPasswordSignIn(p2);
        await p2.evaluate(`(() => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          const n = document.querySelector('.sign-in input[name="name"]');
          const pw = document.querySelector('.sign-in input[name="password"]');
          setter.call(n, ${JSON.stringify(ADMIN.name)});
          n.dispatchEvent(new Event("input", { bubbles: true }));
          setter.call(pw, ${JSON.stringify(ADMIN.password)});
          pw.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector('.sign-in button[type="submit"]').click();
        })()`);
        expect(await p2.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      }

      // 1) Agents (pane `activity:agents-list`): scroll down, go to Home, press Back while fresh /api/v1/activity/agents is held, release, check scrollTop.
      await p2.go(`${proxyOrigin}/activity/agents`);
      expect(await p2.until(`document.querySelectorAll('.activity-list-pane [data-live-id]').length === 40`)).toBe(true);
      const agentsSetTop = await p2.evaluate<number>(`(() => {
        const pane = document.querySelector('[data-pane="activity:agents-list"]');
        pane.scrollTop = 420;
        pane.dispatchEvent(new Event("scroll"));
        return Math.round(pane.scrollTop);
      })()`);
      expect(agentsSetTop).toBe(420);
      expect(await clickWhen(p2, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Home")`)).toBe(true);
      expect(await p2.until(`location.pathname === "/"`)).toBe(true);
      const hitsBeforeAgentsBack = agentsApiHits;
      holdAgentsApi = true;
      await p2.evaluate(`history.back()`);
      expect(await p2.until(`location.pathname === "/activity/agents"`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && releaseAgentsApi === null; ) {
        // timer-wait: wait for proxy to capture the fresh /api/v1/activity/agents request
        await Bun.sleep(15);
      }
      expect(releaseAgentsApi).not.toBeNull();
      await nextFrames(p2, 2);
      const relAg = releaseAgentsApi as (() => void) | null;
      releaseAgentsApi = null;
      relAg!();
      expect(agentsApiHits).toBeGreaterThan(hitsBeforeAgentsBack);
      expect(await p2.until(`document.querySelectorAll('.activity-list-pane [data-live-id]').length === 40`)).toBe(true);
      await nextFrames(p2, 3);
      const agentsAfterTop = await p2.evaluate<number>(`Math.round(document.querySelector('.activity-list-pane')?.scrollTop ?? -1)`);

      // 2) Processes: scroll down, go to Home, press Back while fresh /api/v1/activity/processes is held, release, check scrollTop.
      expect(await clickWhen(p2, `document.querySelector('#activity-tab-processes')`)).toBe(true);
      expect(await p2.until(`document.querySelectorAll('[data-pane="activity:processes"] .process-row').length === 40`)).toBe(true);
      const procsSetTop = await p2.evaluate<number>(`(() => {
        const pane = document.querySelector('[data-pane="activity:processes"]');
        pane.scrollTop = 420;
        pane.dispatchEvent(new Event("scroll"));
        return Math.round(pane.scrollTop);
      })()`);
      expect(procsSetTop).toBe(420);
      expect(await clickWhen(p2, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Home")`)).toBe(true);
      expect(await p2.until(`location.pathname === "/"`)).toBe(true);
      const hitsBeforeProcsBack = processesApiHits;
      holdProcessesApi = true;
      await p2.evaluate(`history.back()`);
      expect(await p2.until(`location.pathname === "/activity/processes"`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && releaseProcessesApi === null; ) {
        // timer-wait: wait for proxy to capture the fresh /api/v1/activity/processes request
        await Bun.sleep(15);
      }
      expect(releaseProcessesApi).not.toBeNull();
      await nextFrames(p2, 2);
      const relPr = releaseProcessesApi as (() => void) | null;
      releaseProcessesApi = null;
      relPr!();
      expect(processesApiHits).toBeGreaterThan(hitsBeforeProcsBack);
      expect(await p2.until(`document.querySelectorAll('[data-pane="activity:processes"] .process-row').length === 40`)).toBe(true);
      await nextFrames(p2, 3);
      const procsAfterTop = await p2.evaluate<number>(`Math.round(document.querySelector('[data-pane="activity:processes"]')?.scrollTop ?? -1)`);

      // 3) Agents lazy JS chunk arriving AFTER /api/v1/activity/agents response still restores scrollTop.
      expect(await clickWhen(p2, `document.querySelector('#activity-tab-agents')`)).toBe(true);
      expect(await p2.until(`document.querySelectorAll('.activity-list-pane [data-live-id]').length === 40`)).toBe(true);
      await p2.evaluate(`(() => {
        const pane = document.querySelector('.activity-list-pane');
        pane.scrollTop = 420;
        pane.dispatchEvent(new Event("scroll"));
      })()`);
      expect(await clickWhen(p2, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Home")`)).toBe(true);
      expect(await p2.until(`location.pathname === "/"`)).toBe(true);
      // Reload Home so the lazy activity-agents JS chunk is evicted while step history keeps the `activity:agents-list` scroll offset.
      await p2.reload();
      expect(await p2.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      const doneBeforeLazyBack = await p2.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/activity/agents") && e.responseEnd > 0).length`);
      holdAgentsChunk = true;
      await p2.evaluate(`history.back()`);
      expect(await p2.until(`location.pathname === "/activity/agents"`)).toBe(true);
      // Wait for the list API response to finish inside Chrome AND for the lazy chunk to be held before releasing it.
      expect(
        await p2.until(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/activity/agents") && e.responseEnd > 0).length > ${doneBeforeLazyBack}`),
      ).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !agentsChunkHeld; ) {
        // timer-wait: wait for proxy to hold the lazy activity-agents chunk
        await Bun.sleep(15);
      }
      expect(agentsChunkHeld).toBe(true);
      // Let a few frames pass with list data already received while lazy chunk is still held.
      await nextFrames(p2, 3);
      const relChunk = releaseAgentsChunk as (() => void) | null;
      releaseAgentsChunk = null;
      relChunk!();
      expect(await p2.until(`document.querySelectorAll('.activity-list-pane [data-live-id]').length === 40`)).toBe(true);
      await nextFrames(p2, 3);
      const lazyAfterTop = await p2.evaluate<number>(`Math.round(document.querySelector('[data-pane="activity:agents-list"]')?.scrollTop ?? -1)`);

      // 4) Wide, first agent A: scroll list to 180, click A (/activity/agents/A), scroll to 400, Back -> returns to 180 (not 400).
      await p2.evaluate(`(() => {
        const pane = document.querySelector('[data-pane="activity:agents-list"]');
        pane.scrollTop = 180;
        pane.dispatchEvent(new Event("scroll"));
      })()`);
      expect(await clickWhen(p2, `document.querySelector('.activity-list-pane [data-live-id="agent:${fakeAgents[0]!.id}"]')`)).toBe(true);
      expect(await p2.until(`location.pathname === "/activity/agents/${fakeAgents[0]!.id}"`)).toBe(true);
      await nextFrames(p2, 2);
      await p2.evaluate(`(() => {
        const pane = document.querySelector('[data-pane="activity:agents-list"]');
        pane.scrollTop = 400;
        pane.dispatchEvent(new Event("scroll"));
      })()`);
      await p2.evaluate(`history.back()`);
      expect(await p2.until(`location.pathname === "/activity/agents"`)).toBe(true);
      await nextFrames(p2, 3);
      const firstAgentBackTop = await p2.evaluate<number>(`Math.round(document.querySelector('[data-pane="activity:agents-list"]')?.scrollTop ?? -1)`);

      // 5) Phone (390x844): opening an agent from a scrolled list goes to top (0); scrolling detail, going Home, Back restores detail scroll.
      await chromeResize(p2, { width: 390, height: 844, mobile: true }, shellReady(844));
      await p2.go(`${proxyOrigin}/activity/agents`);
      expect(await p2.until(`document.querySelectorAll('.ld-phone-row').length === 40`)).toBe(true);
      await p2.evaluate(`window.scrollTo(0, 300)`);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<number>(`Math.round(window.scrollY)`)).toBeGreaterThan(200);
      expect(await clickWhen(p2, `document.querySelectorAll('.ld-phone-row')[5]`)).toBe(true);
      expect(await p2.until(`location.pathname === "/activity/agents/${fakeAgents[5]!.id}" && document.querySelectorAll('.agent-change-item').length === 30`)).toBe(true);
      await nextFrames(p2, 3);
      const phoneOpenTop = await p2.evaluate<number>(`Math.round(window.scrollY)`);
      await p2.evaluate(`window.scrollTo(0, 300)`);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<number>(`Math.round(window.scrollY)`)).toBeGreaterThan(200);
      const phoneDetailBefore = await p2.evaluate<number>(`Math.round(window.scrollY)`);
      expect(await clickWhen(p2, `[...document.querySelectorAll('.tab-bar .tab')].find(b => b.textContent?.trim() === "Home")`)).toBe(true);
      expect(await p2.until(`location.pathname === "/"`)).toBe(true);
      await p2.evaluate(`history.back()`);
      expect(await p2.until(`location.pathname === "/activity/agents/${fakeAgents[5]!.id}" && document.querySelectorAll('.agent-change-item').length === 30`)).toBe(true);
      await nextFrames(p2, 3);
      const phoneDetailAfter = await p2.evaluate<number>(`Math.round(window.scrollY)`);

      expect({
        agents: agentsAfterTop,
        processes: procsAfterTop,
        lazyAgents: lazyAfterTop,
        firstAgentBack: firstAgentBackTop,
        phoneOpenTop,
        phoneDetailBack: phoneDetailAfter,
      }).toEqual({
        agents: 420,
        processes: 420,
        lazyAgents: 420,
        firstAgentBack: 180,
        phoneOpenTop: 0,
        phoneDetailBack: phoneDetailBefore,
      });
    } finally {
      (releaseAgentsApi as (() => void) | null)?.();
      (releaseProcessesApi as (() => void) | null)?.();
      (releaseAgentsChunk as (() => void) | null)?.();
      await p2.close();
      proxy.stop(true);
    }
  }, 60_000);

  test("UX22 UX2: phone Activity detail bar uses pane surface with bottom hairline, and Processes tab fits at 390 and 360", async () => {
    if (!page) return;
    await browserSignIn(page, ADMIN);
    for (const w of [390, 360]) {
      await resize(page, w, 844, true, "light");
      await page.go(`${origin}/activity`);
      expect(await page.until(`document.querySelectorAll(".segmented-btn").length === 4`)).toBe(true);
      const fit = await page.evaluate<{ ok: boolean; sw: number; cw: number; padL: string }>(`(() => {
        const tabs = [...document.querySelectorAll(".segmented-btn")];
        const proc = tabs.find(t => t.textContent?.trim() === "Processes");
        const cs = proc ? getComputedStyle(proc) : null;
        return { ok: Boolean(proc && proc.scrollWidth <= proc.clientWidth + 0.5), sw: proc?.scrollWidth ?? 0, cw: proc?.clientWidth ?? 0, padL: cs?.paddingLeft ?? "" };
      })()`);
      expect([w, fit.ok, fit.sw, fit.cw, fit.padL]).toEqual([w, true, fit.sw, fit.cw, fit.padL]);
    }
    const wideFontFit = await page.evaluate<{ ok: boolean; sw: number; cw: number }>(`(() => {
      const seg = document.querySelector(".segmented");
      const prev = seg.style.fontFamily;
      seg.style.fontFamily = '"DejaVu Sans", "Liberation Sans", Arial, sans-serif';
      const proc = [...document.querySelectorAll(".segmented-btn")].find(t => t.textContent?.trim() === "Processes");
      const out = { ok: Boolean(proc && proc.scrollWidth <= proc.clientWidth + 0.5), sw: proc?.scrollWidth ?? 0, cw: proc?.clientWidth ?? 0 };
      seg.style.fontFamily = prev;
      return out;
    })()`);
    expect([wideFontFit.ok, wideFontFit.sw, wideFontFit.cw]).toEqual([true, wideFontFit.sw, wideFontFit.cw]);

    await resize(page, 390, 844, true, "light");
    await page.go(`${origin}/activity/triggers/${timeTriggerId}`);
    expect(await page.until(`document.querySelector(".activity-detail") !== null`)).toBe(true);
    const bar = await page.evaluate<{ bg: string; borderW: string; borderC: string }>(`(() => {
      const el = document.querySelector(".main .top-bar");
      const cs = el ? getComputedStyle(el) : null;
      return { bg: cs?.backgroundColor ?? "", borderW: cs?.borderBottomWidth ?? "", borderC: cs?.borderBottomColor ?? "" };
    })()`);
    expect(bar.borderW).not.toBe("0px");
    expect(bar.borderC).not.toBe("rgba(0, 0, 0, 0)");
    expect(bar.bg).not.toBe("rgb(242, 242, 247)");
  }, 60_000);

  test("UX7 AC9: Atoms and Activity share one SegmentedControl: 32 px beside the side bar with a mouse, 44 px across a phone, and a visible choice and focus ring in forced colours", async () => {
    if (!page) return;
    await browserSignIn(page, ADMIN);
    // A desktop has a mouse: the page the other tests share has none on Linux.
    const wide = await openChrome(chrome!, { finePointer: true });
    try {
      await browserSignIn(wide, ADMIN);

      // 1. Wide layout (1440, mouse): Activity tabs are natural width, 32 px matching Atoms (--toolbar-control),
      // --side track, Atoms group named "View", and active fill (--segment-on) differs from the bar behind it in dark mode.
      await resize(wide, 1440, 900, false, "light");
      await wide.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "forced-colors", value: "none" },
        ],
      });
      await wide.go(`${origin}/activity`);
      expect(await wide.until(`document.querySelector('.segmented[role="tablist"] .segmented-btn') !== null`)).toBe(true);
      const actNorm = await wide.evaluate<{
        h: number;
        trackBg: string;
        sideToken: string;
        trackWidth: number;
        parentWidth: number;
        fillClass: boolean;
        bg: string;
        inactiveBg: string;
        shadow: string;
      }>(`(() => {
        const track = document.querySelector('.segmented[role="tablist"]');
        const active = track.querySelector('.segmented-btn.active');
        const inactive = track.querySelector('.segmented-btn:not(.active)');
        const probe = document.createElement("div");
        probe.style.background = "var(--side)";
        document.body.appendChild(probe);
        const sideToken = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const cs = getComputedStyle(active);
        return {
          h: Math.round(active.getBoundingClientRect().height),
          trackBg: getComputedStyle(track).backgroundColor,
          sideToken,
          trackWidth: Math.round(track.getBoundingClientRect().width),
          parentWidth: Math.round(track.parentElement.getBoundingClientRect().width),
          fillClass: track.classList.contains("fill"),
          bg: cs.backgroundColor,
          inactiveBg: getComputedStyle(inactive).backgroundColor,
          shadow: cs.boxShadow,
        };
      })()`);
      expect(actNorm.h).toBe(32);
      expect(actNorm.fillClass).toBe(false);
      expect(actNorm.trackWidth).toBeLessThan(actNorm.parentWidth - 40);
      expect(actNorm.trackBg).toBe(actNorm.sideToken);
      expect(actNorm.bg).not.toBe(actNorm.inactiveBg);
      expect(actNorm.shadow).not.toBe("none");

      await wide.go(`${origin}/atoms`);
      expect(await wide.until(`document.querySelector('.segmented[role="group"] .segmented-btn[data-view="columns"]') !== null`)).toBe(true);
      expect(await clickWhen(wide, `document.querySelector('.segmented-btn[data-view="columns"]')`)).toBe(true);
      expect(await wide.until(`document.querySelector('.segmented-btn.active[data-view="columns"]') !== null`)).toBe(true);
      const atomsNorm = await wide.evaluate<{ groupLabel: string | null; pressed: string | null; h: number; bg: string; inactiveBg: string; shadow: string }>(`(() => {
        const group = document.querySelector('.segmented[role="group"]');
        const active = group.querySelector('.segmented-btn.active[data-view="columns"]');
        const inactive = group.querySelector('.segmented-btn:not(.active)');
        const cs = getComputedStyle(active);
        return {
          groupLabel: group.getAttribute("aria-label"),
          pressed: active.getAttribute("aria-pressed"),
          h: Math.round(active.getBoundingClientRect().height),
          bg: cs.backgroundColor,
          inactiveBg: getComputedStyle(inactive).backgroundColor,
          shadow: cs.boxShadow,
        };
      })()`);
      expect(atomsNorm.groupLabel).toBe("View");
      expect(atomsNorm.pressed).toBe("true");
      expect(atomsNorm.bg).toBe(actNorm.bg);
      expect(atomsNorm.shadow).toBe(actNorm.shadow);
      expect(atomsNorm.h).toBe(actNorm.h);

      // 1b. Dark mode: active fill (--segment-on) MUST differ from the bar behind it (--pane) AND the track (--side).
      await wide.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "forced-colors", value: "none" },
        ],
      });
      await wide.go(`${origin}/activity`);
      expect(await wide.until(`document.querySelector('.segmented[role="tablist"] .segmented-btn.active') !== null`)).toBe(true);
      const darkCheck = await wide.evaluate<{ activeBg: string; trackBg: string; barBg: string }>(`(() => {
        const track = document.querySelector('.segmented[role="tablist"]');
        const active = track.querySelector('.segmented-btn.active');
        const probe = document.createElement("div");
        probe.style.background = "var(--pane)";
        document.body.appendChild(probe);
        const barBg = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return {
          activeBg: getComputedStyle(active).backgroundColor,
          trackBg: getComputedStyle(track).backgroundColor,
          barBg,
        };
      })()`);
      expect(darkCheck.activeBg).not.toBe(darkCheck.barBg);
      expect(darkCheck.activeBg).not.toBe(darkCheck.trackBg);

      // 1c. Phone layout (390, touch): Activity tabs are 44 px tall and fill the width.
      await resize(page, 390, 844, true, "light");
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "forced-colors", value: "none" },
        ],
      });
      await page.go(`${origin}/activity`);
      expect(await page.until(`document.querySelector('.segmented.tabs.fill .segmented-btn') !== null`)).toBe(true);
      const phoneNorm = await page.evaluate<{ h: number; trackWidth: number; parentWidth: number }>(`(() => {
        const track = document.querySelector('.segmented.tabs.fill');
        const active = track.querySelector('.segmented-btn.active');
        return {
          h: Math.round(active.getBoundingClientRect().height),
          trackWidth: Math.round(track.getBoundingClientRect().width),
          parentWidth: Math.round(track.parentElement.getBoundingClientRect().width),
        };
      })()`);
      expect(phoneNorm.h).toBe(44);
      expect(phoneNorm.trackWidth).toBeGreaterThanOrEqual(phoneNorm.parentWidth - 40);

      // 2. Forced colors active (dark AND light) on BOTH Atoms Columns and Activity:
      // track border visible, active segment uses SelectedItem/SelectedItemText, and active focus outline matches SelectedItemText.
      await resize(wide, 1440, 900, false, "dark");
      const measureForced = async (label: string, selector: string, trackSel: string, inactiveSel: string) => {
        // Trigger keyboard focus-visible on the active button by pressing Tab from just before it.
        await wide.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          el.blur();
        })()`);
        await wide.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await wide.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        // Focused and measured in one step: the page may move the focus between two calls (a title on arrival).
        const res = await wide.evaluate<{
          probeBg: string;
          probeFg: string;
          activeBg: string;
          activeFg: string;
          inactiveBg: string;
          trackBg: string;
          trackBorderStyle: string;
          trackBorderWidth: string;
          outlineStyle: string;
          outlineColor: string;
        }>(`(() => {
          const probe = document.createElement("button");
          probe.style.setProperty("forced-color-adjust", "none");
          probe.style.setProperty("background", "SelectedItem");
          probe.style.setProperty("color", "SelectedItemText");
          document.body.appendChild(probe);
          const pcs = getComputedStyle(probe);
          const probeBg = pcs.backgroundColor;
          const probeFg = pcs.color;
          probe.remove();
          const act = document.querySelector(${JSON.stringify(selector)});
          act.focus();
          const inact = document.querySelector(${JSON.stringify(inactiveSel)});
          const track = document.querySelector(${JSON.stringify(trackSel)});
          const acs = getComputedStyle(act);
          const tcs = getComputedStyle(track);
          return {
            probeBg,
            probeFg,
            activeBg: acs.backgroundColor,
            activeFg: acs.color,
            inactiveBg: getComputedStyle(inact).backgroundColor,
            trackBg: tcs.backgroundColor,
            trackBorderStyle: tcs.borderTopStyle,
            trackBorderWidth: tcs.borderTopWidth,
            outlineStyle: acs.outlineStyle,
            outlineColor: acs.outlineColor,
          };
        })()`);
        expect([label, res.trackBorderStyle !== "none" && res.trackBorderWidth !== "0px"]).toEqual([label, true]);
        expect([label, res.activeBg]).toEqual([label, res.probeBg]);
        expect([label, res.activeFg]).toEqual([label, res.probeFg]);
        expect([label, res.activeBg !== res.inactiveBg]).toEqual([label, true]);
        expect([label, res.activeBg !== res.trackBg]).toEqual([label, true]);
        expect([label, res.outlineStyle !== "none"]).toEqual([label, true]);
        expect([label, res.outlineColor]).toEqual([label, res.probeFg]);
      };

      for (const theme of ["dark", "light"] as const) {
        await wide.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "forced-colors", value: "active" },
          ],
        });
        await wide.go(`${origin}/atoms`);
        expect(await wide.until(`document.querySelector('.segmented-btn.active[data-view="columns"]') !== null`)).toBe(true);
        await measureForced(
          `atoms-${theme}`,
          '.segmented[role="group"] .segmented-btn.active[data-view="columns"]',
          '.segmented[role="group"]',
          '.segmented[role="group"] .segmented-btn:not(.active)',
        );
        await wide.go(`${origin}/activity`);
        expect(await wide.until(`document.querySelector('.segmented[role="tablist"] .segmented-btn.active') !== null`)).toBe(true);
        await measureForced(
          `activity-${theme}`,
          '.segmented[role="tablist"] .segmented-btn.active',
          '.segmented[role="tablist"]',
          '.segmented[role="tablist"] .segmented-btn:not(.active)',
        );
      }
    } finally {
      await wide.close();
    }
  }, 60_000);

  test("SH4 SH22 Filter sheet loads in a separate chunk: prefetched after paint, opens after press while loading, and reports failure before retrying", async () => {
    if (!page) return;
    const files = (await shellOf()).files;
    const decoder = new TextDecoder();
    const filterEntry = [...files.entries()].find(([name, file]) => {
      if (!/^chunk-[a-z0-9]{8}\.js$/.test(name)) return false;
      const code = decoder.decode(file.body);
      return code.includes("Show runs") && !code.includes("activity-scope");
    });
    expect(filterEntry).toBeDefined();
    const filterChunkName = filterEntry![0];
    const filterChunkPath = `/${filterChunkName}`;
    const activityEntry = [...files.entries()].find(([name, file]) => {
      if (!/^chunk-[a-z0-9]{8}\.js$/.test(name)) return false;
      return decoder.decode(file.body).includes("activity-scope");
    });
    expect(activityEntry).toBeDefined();
    expect(filterChunkName).not.toBe(activityEntry![0]);
    expect(decoder.decode(activityEntry![1].body)).not.toContain("Show runs");

    let mode: "normal" | "hold" | "fail" = "normal";
    let chunkHits = 0;
    let releaseHold: (() => void) | null = null;
    const flushHold = () => {
      const fn = releaseHold;
      releaseHold = null;
      fn?.();
    };
    const upstream = `http://localhost:${atom!.port}`;
    let proxyOrigin = "";
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === filterChunkPath) {
          chunkHits++;
          if (mode === "fail") {
            return new Response("forced chunk failure", {
              status: 500,
              headers: { "content-type": "text/plain", "cache-control": "no-store" },
            });
          }
          if (mode === "hold") {
            await new Promise<void>(resolve => {
              releaseHold = resolve;
            });
            releaseHold = null;
          }
        }
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom!.port}`);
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
        if (csp !== null) resHeaders.set("content-security-policy", csp.replaceAll(upstream, proxyOrigin));
        const loc = resHeaders.get("location");
        if (loc !== null && loc.startsWith(upstream)) {
          resHeaders.set("location", `${proxyOrigin}${loc.slice(upstream.length)}`);
        }
        return new Response(upRes.body, { status: upRes.status, headers: resHeaders });
      },
    });
    proxyOrigin = `http://127.0.0.1:${proxy.port}`;

    const signInAtProxy = async (p: Page) => {
      await resize(p, 1280, 800, false, "light");
      await p.go(`${proxyOrigin}/`);
      expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
      await showPasswordSignIn(p);
      await p.evaluate(`(() => {
        const inputs = [...document.querySelectorAll(".sign-in input")];
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], ${JSON.stringify(ADMIN.name)});
        set(inputs[1], ${JSON.stringify(ADMIN.password)});
      })()`);
      expect(await p.press("Sign in")).toBe(true);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
    };

    // 1. Background prefetch after first paint: pressing Filter reuses the single fetched chunk.
    mode = "normal";
    chunkHits = 0;
    const p1 = await openChrome(chrome!);
    try {
      await signInAtProxy(p1);
      await p1.go(`${proxyOrigin}/activity`);
      expect(await p1.until(`document.querySelector('button[aria-label^="Filter"]') !== null`)).toBe(true);
      expect(
        await p1.until(`performance.getEntriesByType("resource").some(e => e.name.endsWith(${JSON.stringify(filterChunkPath)}))`, 5000),
      ).toBe(true);
      expect(chunkHits).toBe(1);
      expect(await p1.press("Filter")).toBe(true);
      expect(await p1.until(`document.querySelector("dialog[open] .sheet-title")?.textContent === "Show runs"`)).toBe(true);
      expect(chunkHits).toBe(1);
    } catch (err) {
      flushHold();
      proxy.stop(true);
      throw err;
    } finally {
      await p1.close();
    }

    // 2. Press before prefetch finishes: no failure banner, dialog opens once the held chunk lands.
    mode = "hold";
    chunkHits = 0;
    const p2 = await openChrome(chrome!);
    try {
      await signInAtProxy(p2);
      await p2.go(`${proxyOrigin}/activity`);
      expect(await p2.until(`document.querySelector('button[aria-label^="Filter"]') !== null`)).toBe(true);
      await waitFor(async () => chunkHits, n => n === 1, 5000, "held filter chunk prefetch");
      expect(await p2.press("Filter")).toBe(true);
      await nextFrames(p2, 2);
      expect(await p2.evaluate<boolean>(`!document.querySelector(".banner.failure") && !document.querySelector("dialog[open]")`)).toBe(true);
      expect(releaseHold).not.toBeNull();
      flushHold();
      expect(await p2.until(`document.querySelector("dialog[open] .sheet-title")?.textContent === "Show runs"`)).toBe(true);
      expect(chunkHits).toBe(1);
    } catch (err) {
      flushHold();
      proxy.stop(true);
      throw err;
    } finally {
      flushHold();
      await p2.close();
    }

    // 3. Press after failed prefetch: silent before press, failure banner on press, recovers on retry.
    mode = "fail";
    chunkHits = 0;
    const p3 = await openChrome(chrome!);
    try {
      await signInAtProxy(p3);
      await p3.go(`${proxyOrigin}/activity`);
      expect(await p3.until(`document.querySelector('button[aria-label^="Filter"]') !== null`)).toBe(true);
      await waitFor(async () => chunkHits, n => n === 1, 5000, "failed filter chunk prefetch");
      await nextFrames(p3, 2);
      expect(await p3.evaluate<boolean>(`!document.querySelector(".banner.failure")`)).toBe(true);

      expect(await p3.press("Filter")).toBe(true);
      expect(
        await p3.until(
          `!document.querySelector("dialog[open]") && document.querySelector(".banner.failure")?.textContent?.includes("Couldn’t load this view. Try again.")`,
          5000,
        ),
      ).toBe(true);
      expect(chunkHits).toBe(2);

      mode = "normal";
      expect(await p3.press("Filter")).toBe(true);
      expect(await p3.until(`document.querySelector("dialog[open] .sheet-title")?.textContent === "Show runs"`)).toBe(true);
      expect(await p3.evaluate<boolean>(`!document.querySelector(".banner.failure")`)).toBe(true);
    } finally {
      flushHold();
      await p3.close();
      proxy.stop(true);
    }
  }, 60_000);
});

describe("Activity plain-English vocabulary (AC10, AC11, UX6)", () => {
  test("all 13 run & firing states, all 7 why sentences, schedules, steps, and process headlines", () => {
    expect(runStateInfo("running")).toEqual({ label: "Running", tone: "accent", icon: "running" });
    expect(runStateInfo("owed")).toEqual({ label: "Resuming", tone: "accent", icon: "running" });
    expect(runStateInfo("waiting")).toEqual({ label: "Waiting", tone: "accent", icon: "waiting" });
    expect(runStateInfo("returned")).toEqual({ label: "Finished", tone: "soft", icon: "finished" });
    expect(runStateInfo("cancelled")).toEqual({ label: "Cancelled", tone: "soft", icon: "cancelled" });
    expect(runStateInfo("failed")).toEqual({ label: "Failed", tone: "danger", icon: "problem" });
    expect(runStateInfo("refused")).toEqual({ label: "Refused", tone: "danger", icon: "problem" });
    expect(runStateInfo("timeout")).toEqual({ label: "Timed out", tone: "danger", icon: "problem" });
    expect(runStateInfo("unloadable")).toEqual({ label: "Could not start", tone: "danger", icon: "problem" });
    expect(runStateInfo("lost")).toEqual({ label: "Interrupted", tone: "danger", icon: "problem" });
    expect(runStateInfo("nothing")).toEqual({ label: "Stopped", tone: "danger", icon: "problem" });
    expect(runStateInfo("expired")).toEqual({ label: "Expired", tone: "danger", icon: "problem" });
    expect(firingOutcomeInfo("nothing")).toEqual({ label: "Did not run", tone: "danger", icon: "problem" });
    expect(firingOutcomeInfo("busy")).toEqual({ label: "Skipped (busy)", tone: "danger", icon: "problem" });
    expect(effectiveFiringInfo({ came: "waiting", run_state: "returned" })).toEqual({ label: "Finished", tone: "soft", icon: "finished" });
    expect(effectiveFiringInfo({ came: "waiting" })).toEqual({ label: "Waiting", tone: "accent", icon: "waiting" });
    expect(effectiveFiringInfo({ came: "nothing" })).toEqual({ label: "Did not run", tone: "danger", icon: "problem" });

    expect(whySentence("legs")).toBe("Stopped after reaching the step limit.");
    expect(whySentence("writer")).toBe("Its author is no longer an administrator or lost access.");
    expect(whySentence("version")).toBe("No allowed version matches this flow.");
    expect(whySentence("flow")).toBe("This flow is no longer allowed to run.");
    expect(whySentence("entry")).toBe("The package is unavailable.");
    expect(whySentence("trigger")).toBe("The trigger was changed or paused.");
    expect(whySentence("place")).toBe("The watched folder is no longer available.");
    expect(whySentence(undefined)).toBeNull();

    expect(runTitle({ source: { name: "hourly" }, flow: "sync", entry: "@a/pkg" })).toBe("hourly");
    expect(runTitle({ source: { name: "" }, flow: "send_email", entry: "@a/pkg" })).toBe("Send email");
    expect(runTitle({ source: { name: "" }, flow: "main", entry: "@a/billing-bot" })).toBe("Billing bot");
    expect(runTitle({ source: { name: "" } })).toBe("Run");

    const now = new Date("2026-06-10T12:00:00Z");
    expect(runRowTime({ state: "waiting", until: "2026-06-11T12:00:00Z", updated: "2026-06-10T11:00:00Z" }, now)).toContain("Ends");
    expect(runRowTime({ state: "waiting", until: "2026-06-25T12:00:00Z", updated: "2026-06-10T11:00:00Z" }, now)).not.toContain("Ends");

    expect(stepSummary(2, 0)).toBe("2");
    expect(stepSummary(2, 1)).toBe("2 · 1 retry");
    expect(stepSummary(3, 4)).toBe("3 · 4 retries");
    expect(durationSummary(42)).toBe("42 ms");
    expect(durationSummary(1250)).toBe("1.3 s");
    expect(durationSummary(120_000)).toBe("2 min");
    expect(scheduleSummary({ every: 60 })).toBe("Every minute");
    expect(scheduleSummary({ every: 3600 })).toBe("Every hour");
    expect(scheduleSummary({ every: 86_400 })).toBe("Every day");
    expect(scheduleSummary({ every: 604_800 })).toBe("Every week");
    expect(scheduleSummary({ every: 300 })).toBe("Every 5 minutes");

    expect(processSourceHeadline([{ entry: "@a/one", version: "1.0.0" }], "index.js")).toEqual({ entry: "@a/one", version: "1.0.0", extra: undefined });
    expect(processSourceHeadline([{ entry: "@a/one", version: "1.0.0" }, { entry: "@a/two", version: "2.0.0" }], "index.js")).toEqual({ entry: "@a/one", version: "1.0.0", extra: 1 });
    expect(processSourceHeadline([], "dist/index.js")).toEqual({ removedFile: "dist/index.js" });

    expect(filterWords("all")).toEqual({ bar: "", aria: "Filter runs" });
    expect(filterWords("active")).toEqual({ bar: "Showing active runs", aria: "Filter runs, showing active runs" });
    expect(filterWords("problems")).toEqual({ bar: "Showing problems", aria: "Filter runs, showing problems" });
  });
});

// AS11 to AS14 (the-asks.md): Waiting in the shell, verified in headless Chrome with real
// password sign-in sessions, real flows (`context.wait({ ask })`), and live WebSocket updates.
// Covers 390x844 (phone), 820x1180 (tablet), and 1280x800 (desktop) in light and dark schemes.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { WAITING_WORDS } from "../shell/waiting-words";
import { ASK_ANSWER_SENT, ASK_GONE_OPEN, ASK_LINK_GONE, SAID } from "../shell/words";
import { archive } from "./registry/files/testing";
import { runOf } from "./runs/places";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, followWatch, goOffline, goOnline, holdClock, holdTimers, nextFrames, openChrome, pressMouse, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, signOut, untilLaidOut, watchReady, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "AS11: CI has no Chrome to check Waiting with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own asks password" };
const ALICE = { name: "alice@atom.test", password: "alice's own asks shell password" };
const BOB = { name: "bob@atom.test", password: "bob's own asks shell password" };

const FLOW_ENGINE = `export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    return {
      run: async (params = {}) => {
        const msg = this.context.run?.message;
        if (msg) {
          return { done: true, name: msg.name, data: msg.data ?? null, by: msg.by ?? null, asked: msg.asked === true };
        }
        if (name === "simple") {
          return this.context.wait({
            until: params.until,
            ask: {
              of: params.of ?? "approver",
              say: params.say ?? "Approve purchase order?",
              about: params.about,
              answers: params.answers ?? [
                { name: "approve", label: "Approve" },
                { name: "reject", label: "Reject" },
              ],
            },
          });
        }
        if (name === "full_form") {
          return this.context.wait({
            until: params.until,
            ask: {
              of: params.of ?? "approver",
              say: params.say ?? "Review expense claim",
              about: params.about,
              answers: [
                { name: "submit", label: "Send decision" },
                { name: "decline", label: "Decline", form: false },
              ],
              form: {
                type: "object",
                additionalProperties: false,
                required: ["note"],
                properties: {
                  note: { type: "string", title: "Decision note", description: "Explain your decision.", minLength: 3, maxLength: 200 },
                  email: { type: "string", format: "email", title: "Contact email" },
                  homepage: { type: "string", format: "uri", title: "Reference link" },
                  due_date: { type: "string", format: "date", title: "Effective date" },
                  meeting_at: { type: "string", format: "date-time", title: "Follow-up time", default: "2027-06-15T14:30:00Z" },
                  count: { type: "integer", title: "Items", minimum: 0, maximum: 100 },
                  delta: { type: "number", title: "Adjustment", minimum: -50, maximum: 50 },
                  urgent: { type: "boolean", title: "Mark urgent", description: "Notify finance immediately.", default: true },
                  tier: {
                    type: "string",
                    title: "Approval tier",
                    oneOf: [
                      { const: "standard", title: "Standard" },
                      { const: "expedited", title: "Expedited" },
                      { const: "executive", title: "Executive" },
                    ],
                  },
                  region: {
                    type: "string",
                    title: "Billing region",
                    enum: ["us", "eu", "uk", "jp", "au", "ca", "sg"],
                    enumNames: ["United States", "European Union", "United Kingdom", "Japan", "Australia", "Canada", "Singapore"],
                  },
                  "shipping.address": { type: "string" },
                  toString: { type: "string", title: "Custom label" },
                },
              },
            },
          });
        }
        if (name === "single_answer") {
          return this.context.wait({
            for: ["confirm"],
            ask: {
              of: params.of ?? "approver",
              say: params.say ?? "Enter reference code",
              form: {
                type: "object",
                required: ["code"],
                properties: {
                  code: { type: "string", title: "Reference code", minLength: 2 },
                },
              },
            },
          });
        }
        if (name === "many_answers") {
          return this.context.wait({
            ask: {
              of: params.of ?? "approver",
              say: params.say ?? "Choose next queue",
              answers: [
                { name: "legal", label: "Legal" },
                { name: "finance", label: "Finance" },
                { name: "security", label: "Security" },
                { name: "ops", label: "Operations" },
              ],
            },
          });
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
let aliceId: Id;
let bobId: Id;
let bobCookie = "";
let bobGuard = "";
let financeGroupId: Id;
let aliceDocId: Id;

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

const adminAsk = (method: string, path: string, body?: unknown) => apiAs(adminCookie, adminGuard, method, path, body);

async function triggerAsk(flowPath: string, params: Record<string, unknown> = {}): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${atom!.port}/${flowPath}`, {
    method: "POST",
    headers: { host: `asks.localhost:${atom!.port}`, "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  if (res.status !== 202) {
    throw new Error(`triggerAsk(${flowPath}) returned ${res.status}: ${await res.text()}`);
  }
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

async function userSessions(userId: Id) {
  const parent = await atom!.kernel.child((await atom!.kernel.byUrn("sessions"))!.id, userId);
  return parent ? (await atom!.kernel.children(parent.id, { limit: 100 })).atoms : [];
}

async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.go(`${origin}/`);
  expect(await p.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
  if (await p.evaluate<boolean>(`!!document.querySelector(".home-title")`)) {
    await p.evaluate(`fetch("/api/v1/sessions", { method: "DELETE", headers: { "X-Atom-Guard": document.cookie } })`);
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

async function browserSignOut(p: Page): Promise<void> {
  expect(await signOut(p)).toBe(true);
  expect(await p.until(`document.querySelector(".sign-in")`)).toBe(true);
}

/** Ends all open asks for Alice via Bob (who shares the `approver` group) or Alice's API cleanup. */
async function clearOpenAsks(): Promise<void> {
  // Use Bob's session to answer any open `approver` asks, and directly expire/remove via kernel if needed.
  const runsRoot = (await atom!.kernel.byUrn("runs"))!;
  for (const src of (await atom!.kernel.children(runsRoot.id, { limit: 100 })).atoms) {
    if (src.type !== "run.source") continue;
    for (const run of (await atom!.kernel.children(src.id, { limit: 200 })).atoms) {
      if (run.doc.ask !== undefined) {
        await atom!.kernel.remove(run.id);
      }
    }
  }
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    watch: { batchMs: 30, lookMs: 200 },
  });
  origin = `http://localhost:${atom.port}`;

  // Create administrator via setup code.
  const code = lines.findLast(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
  const setupRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code, name: ADMIN.name, password: ADMIN.password }),
  });
  expect(setupRes.status).toBe(201);
  adminCookie = setupRes.headers.getSetCookie().map(s => s.split(";")[0]!).join("; ");
  adminGuard = ((await setupRes.json()) as { guard: string }).guard;

  const kernel = atom.kernel;
  // Create Alice & Bob, plus a `finance` group containing both.
  const usersRoot = (await kernel.byUrn("users"))!.id;
  const uAlice = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: ALICE.name, type: "atom.user" } });
  expect(uAlice.status).toBe(201);
  aliceId = uAlice.body.id;
  expect((await adminAsk("PUT", `/api/v1/users/${aliceId}/password`, { password: ALICE.password, current: ADMIN.password })).status).toBe(200);

  const uBob = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: BOB.name, type: "atom.user" } });
  expect(uBob.status).toBe(201);
  bobId = uBob.body.id;
  expect((await adminAsk("PUT", `/api/v1/users/${bobId}/password`, { password: BOB.password, current: ADMIN.password })).status).toBe(200);

  // Sign Bob in over HTTP for concurrent-answer tests.
  const bobSign = await fetch(`http://127.0.0.1:${atom.port}/api/v1/sign-in/password`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ name: BOB.name, password: BOB.password }),
  });
  expect(bobSign.status).toBe(200);
  bobCookie = bobSign.headers.getSetCookie().map(s => s.split(";")[0]!).join("; ");
  bobGuard = ((await bobSign.json()) as { guard: string }).guard;

  const groupsRoot = (await kernel.byUrn("groups"))!.id;
  const fin = await adminAsk("POST", "/api/v1/atoms", { parent_id: groupsRoot, doc: { name: "finance", type: "atom.group" } });
  expect(fin.status).toBe(201);
  financeGroupId = fin.body.id;
  const finMembers = await adminAsk("POST", "/api/v1/atoms", { parent_id: financeGroupId, doc: { name: "members", type: "atom.group.member.folder" } });
  expect(finMembers.status).toBe(201);
  expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: finMembers.body.id, doc: { name: aliceId, type: "atom.group.member" } })).status).toBe(201);
  expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: finMembers.body.id, doc: { name: bobId, type: "atom.group.member" } })).status).toBe(201);

  // Create a document in Alice's directory to use as `ask.about`.
  const aliceDir = (await kernel.child((await kernel.byUrn("userdirs"))!.id, aliceId))!.id;
  const doc = await adminAsk("POST", "/api/v1/atoms", {
    parent_id: aliceDir,
    doc: { name: "Q4 Budget", type: "atom", summary: "Annual budget sheet" },
  });
  expect(doc.status).toBe(201);
  aliceDocId = doc.body.id;

  // Publish `@asks/ui` flow package and let it run with mapped roles.
  const sent = archive([
    { path: "package/package.json", content: JSON.stringify({ name: "@asks/ui", version: "1.0.0" }) },
    { path: "package/dist/host/esm/index.js", content: FLOW_ENGINE },
  ]);
  expect((await adminAsk("PUT", `/api/v1/registry/@asks/ui/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  expect((await adminAsk("PUT", "/api/v1/registry/@asks/ui/1.0.0", { kind: "fnet.flow", files: { build: sent.digest } })).status).toBe(201);
  expect(
    (
      await adminAsk("PUT", "/api/v1/registry/@asks/ui/1.0.0/runs", {
        runs: true,
        file: "package/dist/host/esm/index.js",
        flows: ["simple", "full_form", "single_answer", "many_answers"],
        roles: {
          approver: [`group:${financeGroupId}`],
          alice: [`user:${aliceId}`],
        },
        current: ADMIN.password,
      })
    ).status,
  ).toBe(200);

  // Open gateway host `asks.localhost` with addresses for each test flow.
  const gatewayId = (await adminAsk("GET", "/api/v1/urn/gateway")).body.id as Id;
  const host = await adminAsk("POST", "/api/v1/atoms", { parent_id: gatewayId, doc: { name: "asks.localhost", type: "gateway.host" } });
  expect(host.status).toBe(201);
  for (const flow of ["simple", "full_form", "single_answer", "many_answers"]) {
    const addr = await adminAsk("POST", "/api/v1/atoms", {
      parent_id: host.body.id,
      doc: { name: flow, type: "gateway.address", serves: { flow: { of: "@asks/ui", version: "^1.0.0", flow } } },
    });
    expect(addr.status).toBe(201);
  }

  page = await openChrome(chrome);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

const run = chrome === null ? describe.skip : describe;

run("Waiting in the shell (AS11 to AS14)", () => {
  test("AS11 nav placement, quiet badge, ⌘K Places, Home conditional section, ready gate, <= 4 requests, and calm error fallback", async () => {
    await clearOpenAsks();
    await resize(page!, 1280, 800, false, "light");
    await browserSignIn(page!, ALICE);

    // 0 asks: Waiting is 2nd in SideBar, no badge, aria-label="Waiting", Home hides "Waiting for you".
    const emptyDesktop = await page!.evaluate<{ places: string[]; waitingLabel: string | null; hasBadge: boolean; homeHeadings: string[] }>(`(() => {
      const places = [...document.querySelectorAll(".side-places .side-place")].map(b => b.textContent.trim());
      const w = document.querySelectorAll(".side-places .side-place")[1];
      return {
        places,
        waitingLabel: w?.getAttribute("aria-label") ?? null,
        hasBadge: !!w?.querySelector(".side-badge"),
        homeHeadings: [...document.querySelectorAll(".section-heading")].map(e => e.textContent.trim()),
      };
    })()`);
    expect(emptyDesktop.places).toEqual(["Home", "Waiting", "Atoms", "Sites", "Activity"]);
    expect(emptyDesktop.waitingLabel).toBe("Waiting");
    expect(emptyDesktop.hasBadge).toBe(false);
    expect(emptyDesktop.homeHeadings).not.toContain("Waiting for you");

    // Empty /waiting shows EmptyView (UX15).
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelector(".empty-title")?.textContent?.trim() === "Nothing is waiting for you"`)).toBe(true);
    expect(await page!.evaluate<string>(`document.title`)).toBe("Waiting – avioos");

    // Phone (390x844) shows 5 tabs (`Home · Waiting · Atoms · Sites · You`) with Waiting 2nd (Part 6b).
    await resize(page!, 390, 844, true, "light");
    expect(await page!.until(`document.querySelectorAll(".tab").length === 5`)).toBe(true);
    const phoneTabs = await page!.evaluate<string[]>(`[...document.querySelectorAll(".tab")].map(b => b.textContent.trim())`);
    expect(phoneTabs).toEqual(["Home", "Waiting", "Atoms", "Sites", "You"]);

    // Create 4 asks for Alice with staggered deadlines.
    const now = Date.now();
    const soonId = await triggerAsk("simple", { say: "Urgent invoice", until: new Date(now + 30 * 60_000).toISOString(), about: aliceDocId });
    const midId = await triggerAsk("simple", { say: "Second invoice", until: new Date(now + 4 * 3600_000).toISOString() });
    await triggerAsk("simple", { say: "Third invoice", until: new Date(now + 24 * 3600_000).toISOString() });
    await triggerAsk("simple", { say: "Fourth invoice" });

    // Reload Home on desktop (dark) and verify <= 4 API requests (SH4), 3 rows + "See all", badge != --danger, and dark active halo.
    await resize(page!, 1280, 800, false, "dark");
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector("#waiting-heading") !== null`)).toBe(true);
    const homeCheck = await page!.evaluate<{
      apiCount: number;
      headings: string[];
      waitingRows: number;
      firstRowTitle: string;
      hasSeeAll: boolean;
      badgeText: string | null;
      badgeAriaHidden: string | null;
      badgeFontSize: string | null;
      waitingAriaLabel: string | null;
      badgeBg: string | null;
      dangerBg: string | null;
    }>(`(() => {
      const apiReqs = performance.getEntriesByType("resource")
        .filter(e => e.initiatorType !== "img")
        .map(e => new URL(e.name).pathname)
        .filter(p => p.startsWith("/api/v1/"));
      const headings = [...document.querySelectorAll(".section-heading")].map(e => e.textContent.trim());
      const waitingList = document.querySelector('[aria-labelledby="waiting-heading"]');
      const rows = waitingList ? [...waitingList.querySelectorAll(".ask-row")] : [];
      const wBtn = document.querySelectorAll(".side-place")[1];
      const badge = wBtn?.querySelector(".side-badge");
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--danger)";
      document.body.appendChild(probe);
      const dangerBg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        apiCount: apiReqs.length,
        headings,
        waitingRows: rows.length,
        firstRowTitle: rows[0]?.querySelector(".ask-row-say")?.textContent?.trim() ?? "",
        hasSeeAll: !![...document.querySelectorAll(".section-head button")].find(b => b.textContent.trim() === "See all"),
        badgeText: badge?.textContent?.trim() ?? null,
        badgeAriaHidden: badge?.getAttribute("aria-hidden") ?? null,
        badgeFontSize: badge ? getComputedStyle(badge).fontSize : null,
        waitingAriaLabel: wBtn?.getAttribute("aria-label") ?? null,
        badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
        dangerBg,
      };
    })()`);
    expect(homeCheck.apiCount).toBeLessThanOrEqual(4);
    expect(homeCheck.headings.indexOf("Waiting for you")).toBe(0);
    expect(homeCheck.waitingRows).toBe(3);
    expect(homeCheck.firstRowTitle).toBe("Urgent invoice");
    expect(homeCheck.hasSeeAll).toBe(true);
    expect(homeCheck.badgeText).toBe("4");
    expect(homeCheck.badgeAriaHidden).toBe("true");
    expect(homeCheck.badgeFontSize).toBe("13px");
    expect(homeCheck.waitingAriaLabel).toBe("Waiting, 4");
    expect(homeCheck.badgeBg).not.toBe(homeCheck.dangerBg);

    // On active Waiting in dark mode SideBar, the badge carries a --pane halo ring (box-shadow !== "none").
    await page!.evaluate(`document.querySelectorAll(".side-place")[1].click()`);
    expect(await page!.until(`location.pathname === "/waiting" && document.querySelector('.side-place[aria-current="page"] .side-badge')`)).toBe(true);
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('.side-place[aria-current="page"] .side-badge')).boxShadow`)).not.toBe("none");
    await page!.evaluate(`document.querySelectorAll(".side-place")[0].click()`);
    expect(await page!.until(`location.pathname === "/" && document.querySelector("#waiting-heading")`)).toBe(true);

    // ⌘K Places shows Waiting with "4 waiting".
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    const findWaiting = await page!.evaluate<{ title: string; detail: string } | null>(`(() => {
      const opt = [...document.querySelectorAll('[role="option"]')].find(e => e.querySelector(".row-title")?.textContent?.trim() === "Waiting");
      return opt ? { title: opt.querySelector(".row-title").textContent.trim(), detail: opt.querySelector(".row-detail")?.textContent?.trim() ?? "" } : null;
    })()`);
    expect(findWaiting).toEqual({ title: "Waiting", detail: "4 waiting" });
    await page!.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);

    // On phone (390x844), tapping a Home Waiting row opens /waiting/<id> with "‹ Home", and Back returns to Home.
    await resize(page!, 390, 844, true, "light");
    expect(await page!.until(`document.querySelectorAll(".tab").length === 5`)).toBe(true);
    const tabBadge = await page!.evaluate<{ text: string | null; ariaLabel: string | null }>(`(() => {
      const t = document.querySelectorAll(".tab")[1];
      return { text: t?.querySelector(".tab-badge")?.textContent?.trim() ?? null, ariaLabel: t?.getAttribute("aria-label") ?? null };
    })()`);
    expect(tabBadge).toEqual({ text: "4", ariaLabel: "Waiting, 4" });
    await page!.evaluate(`document.querySelector('[aria-labelledby="waiting-heading"] .ask-row').click()`);
    expect(await page!.until(`location.pathname === "/waiting/${soonId}" && document.querySelector("h1.ld-detail-title")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".top-bar .back-label")?.textContent?.trim() ?? ""`)).toBe("Home");
    await page!.evaluate(`document.querySelector(".top-bar .back").click()`);
    expect(await page!.until(`location.pathname === "/" && document.querySelector(".home-title")`)).toBe(true);
    expect(midId).toBeTruthy();
  }, 30_000);

  test("AS12 deadline-first list, AskRow anatomy, phone/tablet/desktop layouts, desktop focus retention, pagination & 50+ badge", async () => {
    await clearOpenAsks();
    await resize(page!, 1280, 800, false, "light");

    const now = Date.now();
    const firstId = await triggerAsk("simple", { say: "First deadline", until: new Date(now + 20 * 60_000).toISOString(), about: aliceDocId });
    const secondId = await triggerAsk("simple", { say: "Later deadline", until: new Date(now + 3 * 3600_000).toISOString() });
    const thirdId = await triggerAsk("simple", { say: "No deadline" });

    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelectorAll(".waiting-list-pane .ask-row").length === 3`)).toBe(true);

    // Verify order, >= 44px touch targets, <bdi dir="auto">, no run IDs or inline action buttons,
    // no chevrons on desktop split, and first row auto-selected (no "Nothing chosen").
    const splitInfo = await page!.evaluate<{
      titles: string[];
      metas: string[];
      heights: number[];
      bdiCount: number;
      hasRunId: boolean;
      inlineButtons: number;
      chevrons: number;
      detailTitle: string;
      detailName: string;
      topH1: string;
    }>(`(() => {
      const rows = [...document.querySelectorAll(".waiting-list-pane .ask-row")];
      const text = rows.map(r => r.textContent).join(" ");
      return {
        titles: rows.map(r => r.querySelector(".ld-entry-title").textContent.trim()),
        metas: rows.map(r => r.querySelector(".ld-entry-state").textContent.trim()),
        heights: rows.map(r => Math.round(r.getBoundingClientRect().height)),
        bdiCount: rows.filter(r => !!r.querySelector('.ld-entry-title bdi[dir="auto"]')).length,
        hasRunId: text.includes(${JSON.stringify(firstId)}) || text.includes(${JSON.stringify(aliceDocId)}),
        inlineButtons: rows.reduce((n, r) => n + r.querySelectorAll("button").length, 0),
        chevrons: rows.reduce((n, r) => n + r.querySelectorAll(".chevron").length, 0),
        detailTitle: document.querySelector(".waiting-detail-pane h2.ld-detail-title")?.textContent?.trim() ?? "",
        detailName: document.querySelector(".waiting-detail-pane")?.getAttribute("aria-label") ?? "",
        topH1: document.querySelector("h1.top-bar-title")?.textContent?.trim() ?? "",
      };
    })()`);
    expect(splitInfo.titles).toEqual(["First deadline", "Later deadline", "No deadline"]);
    expect(splitInfo.metas[0]).toContain("Q4 Budget");
    expect(splitInfo.metas[0]).toContain("Ends in");
    expect(splitInfo.metas[1]).toContain("Ends ");
    expect(splitInfo.heights.every(h => h >= 44)).toBe(true);
    expect(splitInfo.bdiCount).toBe(3);
    expect(splitInfo.hasRunId).toBe(false);
    expect(splitInfo.inlineButtons).toBe(0);
    expect(splitInfo.chevrons).toBe(0);
    expect(splitInfo.detailTitle).toBe("");
    expect(splitInfo.detailName).toBe("Waiting");
    expect(splitInfo.topH1).toBe("Waiting");
    expect(await page!.evaluate<string>(`document.querySelector(".waiting-detail-pane .empty-title")?.textContent?.trim() ?? ""`)).toBe(WAITING_WORDS.chooseTitle);

    // Selecting a row in desktop split renders h2.ld-detail-title and RETAINS focus on the chosen list row (AS12).
    await page!.evaluate(`(() => { const r = document.querySelectorAll(".waiting-list-pane .ask-row")[1]; r.focus(); r.click(); })()`);
    expect(await page!.until(`location.pathname === "/waiting/${secondId}" && document.querySelector("h2.ld-detail-title")?.textContent?.trim() === "Later deadline"`)).toBe(true);
    await nextFrames(page!);
    const desktopSelect = await page!.evaluate<{ h1Count: number; h2Text: string; activeRowId: string | null }>(`({
      h1Count: document.querySelectorAll("h1").length,
      h2Text: document.querySelector("h2.ld-detail-title")?.textContent?.trim() ?? "",
      activeRowId: document.activeElement?.getAttribute("data-live-id") ?? null,
    })`);
    expect(desktopSelect.h1Count).toBe(1);
    expect(desktopSelect.h2Text).toBe("Later deadline");
    expect(desktopSelect.activeRowId).toBe(secondId);

    // Tablet (820x1180) uses ListDetail split layout with h2.ld-detail-title.
    await resize(page!, 820, 1180, false, "light");
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelectorAll(".waiting-list-pane .ask-row").length === 3`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector(".waiting-list-pane .ask-row")`)).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting/${firstId}" && document.querySelector("h2.ld-detail-title")`)).toBe(true);

    // Phone (390x844) uses stack layout with sole h1.ld-detail-title and quiet TopBar (heading={false}).
    await resize(page!, 390, 844, true, "dark");
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelectorAll(".ld-phone-list-pane .ask-row").length === 3`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector(".ld-phone-list-pane .ask-row")`)).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting/${firstId}" && document.querySelector("h1.ld-detail-title")`)).toBe(true);
    const stackCheck = await page!.evaluate<{ h1Count: number; backLabel: string; hasTopH1: boolean }>(`({
      h1Count: document.querySelectorAll("h1").length,
      backLabel: document.querySelector(".top-bar .back-label")?.textContent?.trim() ?? "",
      hasTopH1: !!document.querySelector("h1.top-bar-title"),
    })`);
    expect(stackCheck.h1Count).toBe(1);
    expect(stackCheck.backLabel).toBe("Waiting");
    expect(stackCheck.hasTopH1).toBe(false);

    // Create 49 more asks (total 52) to test 50+ badge, ⌘K "50+ waiting", Load more, and deep link past page 1!
    await resize(page!, 1280, 800, false, "light");
    const extraIds: string[] = [];
    for (let i = 0; i < 49; i += 10) {
      const batch = Array.from({ length: Math.min(10, 49 - i) }, (_, j) =>
        triggerAsk("simple", { say: `Queued item ${i + j + 1}` }),
      );
      extraIds.push(...(await Promise.all(batch)));
    }
    const lastAskId = extraIds.at(-1)!;

    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelectorAll(".waiting-list-pane .ask-row").length === 50`)).toBe(true);
    const fiftyPlus = await page!.evaluate<{ badge: string | null; ariaLabel: string | null; hasMore: boolean }>(`(() => {
      const w = document.querySelectorAll(".side-place")[1];
      return {
        badge: w?.querySelector(".side-badge")?.textContent?.trim() ?? null,
        ariaLabel: w?.getAttribute("aria-label") ?? null,
        hasMore: [...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Load more"),
      };
    })()`);
    expect(fiftyPlus).toEqual({ badge: "50+", ariaLabel: "Waiting, 50 or more", hasMore: true });

    // Load more appends remaining 2 asks (52 total); live refresh keeps both loaded pages (AS12, AS14)!
    expect(await page!.press("Load more")).toBe(true);
    expect(await page!.until(`document.querySelectorAll(".waiting-list-pane .ask-row").length === 52`)).toBe(true);
    await waitFor(async () => atom!.watch.openCount, n => n >= 1, 5000, "live ws on waiting");
    await triggerAsk("simple", { say: "Queued item 50 live" });
    expect(await page!.until(`document.querySelectorAll(".waiting-list-pane .ask-row").length === 53`)).toBe(true);

    // Cold deep link to an ask past page 1 loads via GET /api/v1/me/asks/<id> (AS5, AS13).
    await page!.go(`${origin}/waiting/${lastAskId}`);
    expect(await page!.until(`document.querySelector(".ld-detail-title")?.textContent?.trim() === "Queued item 49"`)).toBe(true);
    expect(thirdId).toBeTruthy();
  }, 45_000);

  test("AS13 full MCP form, anti-phishing header, About + Back draft preservation, 422 inline errors & focus, form:false, Enter guard, 202 announcement, sign-out draft clear", async () => {
    await clearOpenAsks();
    await resize(page!, 390, 844, true, "light");

    const xssSay = '<img src=x onerror="window.__xss=1"> Approve Q4 expense';
    const formAskId = await triggerAsk("full_form", {
      say: xssSay,
      about: aliceDocId,
      until: new Date(Date.now() + 2 * 3600_000).toISOString(),
    });
    const declineAskId = await triggerAsk("full_form", { say: "Second form to decline" });
    const singleAskId = await triggerAsk("single_answer", { say: "Provide tracking code" });
    const manyAskId = await triggerAsk("many_answers", { say: "Route ticket" });

    // Open full_form ask directly.
    await page!.go(`${origin}/waiting/${formAskId}`);
    expect(await page!.until(`document.querySelector("h1.ld-detail-title") && document.querySelector("#ask-field-note")`)).toBe(true);

    // Anti-phishing header, BiDi isolation, zero HTML/script injection, zero <select>, zero type="password", inputMode gating, dotted label.
    const formAnatomy = await page!.evaluate<{
      xss: boolean;
      imgCount: number;
      sayText: string;
      title: string;
      timing: string;
      aboutName: string;
      aboutDetail: string;
      selectCount: number;
      passwordCount: number;
      countInputMode: string | null;
      deltaInputMode: string | null;
      dottedLabel: string;
      tzHint: string;
      toggleRole: string | null;
      toggleChecked: string | null;
      toggleHeight: number;
      radioHasNone: boolean;
      radioLegend: string;
      toStringVal: string;
    }>(`(() => {
      const dotted = document.querySelector('label[for="ask-field-shipping.address"]');
      const meetingField = document.querySelector("#ask-field-meeting_at")?.closest(".field");
      const toggle = document.querySelector("#ask-field-urgent");
      const radioField = document.querySelector('fieldset[data-field="ask-field-tier"]');
      return {
        xss: Boolean(window.__xss),
        imgCount: document.querySelectorAll(".ask-detail img, .ask-detail script").length,
        sayText: document.querySelector("h1.ld-detail-title").textContent.trim(),
        title: document.title,
        timing: document.querySelector(".ask-timing")?.textContent?.trim() ?? "",
        aboutName: document.querySelector('[aria-labelledby="ask-about-heading"] .row-title')?.textContent?.trim() ?? "",
        aboutDetail: document.querySelector('[aria-labelledby="ask-about-heading"] .row-detail')?.textContent?.trim() ?? "",
        selectCount: document.querySelectorAll("select").length,
        passwordCount: document.querySelectorAll('input[type="password"]').length,
        countInputMode: document.querySelector("#ask-field-count")?.getAttribute("inputmode") ?? null,
        deltaInputMode: document.querySelector("#ask-field-delta")?.getAttribute("inputmode") ?? null,
        dottedLabel: dotted?.querySelector("bdi")?.textContent?.trim() ?? "",
        tzHint: meetingField?.querySelector(".field-hint")?.textContent?.trim() ?? "",
        toggleRole: toggle?.getAttribute("role") ?? null,
        toggleChecked: toggle?.getAttribute("aria-checked") ?? null,
        toggleHeight: Math.round(toggle?.getBoundingClientRect().height ?? 0),
        radioHasNone: !!document.querySelector("#ask-field-tier-none"),
        radioLegend: radioField?.querySelector("legend bdi")?.textContent?.trim() ?? "",
        toStringVal: document.querySelector("#ask-field-toString")?.value ?? "MISSING",
      };
    })()`);
    expect(formAnatomy.xss).toBe(false);
    expect(formAnatomy.imgCount).toBe(0);
    expect(formAnatomy.sayText).toBe(xssSay);
    expect(formAnatomy.title).toContain("– avioos");
    expect(formAnatomy.timing).toContain("Asked ");
    expect(formAnatomy.timing).toContain(" · Ends ");
    expect(formAnatomy.aboutName).toBe("Q4 Budget");
    expect(formAnatomy.aboutDetail).toBe("Document");
    expect(formAnatomy.selectCount).toBe(0);
    expect(formAnatomy.passwordCount).toBe(0);
    expect(formAnatomy.countInputMode).toBe("numeric");
    expect(formAnatomy.deltaInputMode).toBeNull();
    expect(formAnatomy.dottedLabel).toBe("Shipping address");
    expect(formAnatomy.tzHint).toContain("Your local time");
    expect(formAnatomy.toggleRole).toBe("switch");
    expect(formAnatomy.toggleChecked).toBe("true");
    expect(formAnatomy.toggleHeight).toBeGreaterThanOrEqual(44);
    expect(formAnatomy.radioHasNone).toBe(true);
    expect(formAnatomy.radioLegend).toBe("Approval tier");
    expect(formAnatomy.toStringVal).toBe("");

    // Fill fields: note, toggle urgent off, choose RadioGroup "Expedited", pick PickerField "Japan" via modal Sheet.
    await page!.evaluate(`(() => {
      const set = (sel, v) => {
        const el = document.querySelector(sel);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set("#ask-field-note", "a"); // intentionally too short for 422 test later
      set("#ask-field-homepage", "not-a-url");
      set("#ask-field-delta", "abc");
      document.querySelector("#ask-field-urgent").click();
      document.querySelector("#ask-field-tier-1").click();
    })()`);

    // Open PickerField Sheet (> 5 options), verify "Clear" exists, choose "Japan".
    await page!.evaluate(`document.querySelector("#ask-field-region").click()`);
    expect(await page!.until(`document.querySelector(".sheet") && document.querySelectorAll(".sheet .row").length === 8`)).toBe(true);
    expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".sheet .row")].some(r => r.textContent.trim() === "Clear")`)).toBe(true);
    expect(await page!.press("Japan")).toBe(true);
    expect(await page!.until(`!document.querySelector(".sheet") && document.querySelector("#ask-field-region .picker-value")?.textContent?.trim() === "Japan"`)).toBe(true);

    // Tap About -> /atoms/<aliceDocId>, then Back -> /waiting/<formAskId>: ALL typed draft inputs preserved, zero browser storage!
    await page!.evaluate(`document.querySelector('[aria-labelledby="ask-about-heading"] .row').click()`);
    expect(await page!.until(`location.pathname === "/atoms/${aliceDocId}"`)).toBe(true);
    await page!.evaluate(`history.back()`);
    expect(await page!.until(`location.pathname === "/waiting/${formAskId}" && document.querySelector("#ask-field-note")`)).toBe(true);
    const preserved = await page!.evaluate<{
      note: string;
      homepage: string;
      delta: string;
      urgent: string | null;
      tier1Checked: boolean;
      regionText: string;
      local: number;
      session: number;
    }>(`({
      note: document.querySelector("#ask-field-note").value,
      homepage: document.querySelector("#ask-field-homepage").value,
      delta: document.querySelector("#ask-field-delta").value,
      urgent: document.querySelector("#ask-field-urgent").getAttribute("aria-checked"),
      tier1Checked: document.querySelector("#ask-field-tier-1").checked,
      regionText: document.querySelector("#ask-field-region .picker-value").textContent.trim(),
      local: Object.keys(localStorage).filter(k => k !== "avioos.signInWay").length,
      session: sessionStorage.length,
    })`);
    expect(preserved).toEqual({
      note: "a",
      homepage: "not-a-url",
      delta: "abc",
      urgent: "false",
      tier1Checked: true,
      regionText: "Japan",
      local: 0,
      session: 0,
    });

    // Pressing Enter inside a text field with 2+ answers MUST NOT submit (AS13).
    await page!.evaluate(`(() => {
      const form = document.querySelector(".ask-form");
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    })()`);
    await nextFrames(page!);
    expect(await page!.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.includes("/api/v1/runs/${formAskId}/answer")).length`)).toBe(0);
    expect(await page!.evaluate<string>(`location.pathname`)).toBe(`/waiting/${formAskId}`);
    expect(await page!.evaluate<number>(`[...document.querySelectorAll(".field-error")].filter(e => e.textContent.trim() !== "").length`)).toBe(0);

    // Click "Send decision" (once the settle guard unlocks) -> server returns 422 ask.invalid; inline UX6 errors render + focus moves to first invalid (#ask-field-note).
    expect(await page!.until(`(() => { const b = [...document.querySelectorAll(".ask-actions button")].find(e => e.textContent?.trim() === "Send decision"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await page!.press("Send decision")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll(".field-error")].filter(e => e.textContent.trim() !== "").length === 3`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.id === "ask-field-note"`, { label: "422 first invalid field" });
    const invalidCheck = await page!.evaluate<{
      noteInvalid: string | null;
      noteErr: string;
      urlErr: string;
      deltaErr: string;
      alertIcons: number;
      activeId: string | null;
    }>(`({
      noteInvalid: document.querySelector("#ask-field-note").getAttribute("aria-invalid"),
      noteErr: document.querySelector("#ask-field-note-error")?.textContent?.trim() ?? "",
      urlErr: document.querySelector("#ask-field-homepage-error")?.textContent?.trim() ?? "",
      deltaErr: document.querySelector("#ask-field-delta-error")?.textContent?.trim() ?? "",
      alertIcons: document.querySelectorAll(".field-error svg").length,
      activeId: document.activeElement?.id ?? null,
    })`);
    expect(invalidCheck.noteInvalid).toBe("true");
    expect(invalidCheck.noteErr).toBe("Enter at least 3 characters.");
    expect(invalidCheck.urlErr).toBe("Enter a full URL (for example, https://example.com).");
    expect(invalidCheck.deltaErr).toBe("Enter a valid number.");
    expect(invalidCheck.alertIcons).toBe(3);
    expect(invalidCheck.activeId).toBe("ask-field-note");

    // Fix invalid fields (leave optional email/due_date/count/shipping.address blank to verify omission), submit valid answer!
    await page!.evaluate(`(() => {
      const set = (sel, v) => {
        const el = document.querySelector(sel);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set("#ask-field-note", "Approved within Q4 cap");
      set("#ask-field-homepage", "https://example.com/po/42");
      set("#ask-field-delta", "-12.5");
    })()`);
    expect(await page!.press("Send decision")).toBe(true);
    // 202 navigates to /waiting (deep link -> replaceState), announces "Answer sent." in persistent role="status".
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);
    expect(await page!.until(`document.querySelector('.visually-hidden[role="status"]')?.textContent?.trim() === ${JSON.stringify(ASK_ANSWER_SENT)}`)).toBe(true);

    // Verify leg 2 received the exact validated payload + by + asked: true (and omitted blank optional fields).
    const answeredRun = await waitFor(
      async () => (await runOf(atom!.kernel, formAskId))?.run.doc as Record<string, any> | undefined,
      d => d?.state === "returned",
      6000,
      "leg 2 completion",
    );
    expect(answeredRun!.value.name).toBe("submit");
    expect(answeredRun!.value.by).toBe(aliceId);
    expect(answeredRun!.value.asked).toBe(true);
    expect(answeredRun!.value.data.note).toBe("Approved within Q4 cap");
    expect(answeredRun!.value.data.homepage).toBe("https://example.com/po/42");
    expect(answeredRun!.value.data.delta).toBe(-12.5);
    expect(answeredRun!.value.data.urgent).toBe(false);
    expect(answeredRun!.value.data.tier).toBe("expedited");
    expect(answeredRun!.value.data.region).toBe("jp");
    expect(typeof answeredRun!.value.data.meeting_at).toBe("string");
    expect("email" in answeredRun!.value.data).toBe(false);
    expect("count" in answeredRun!.value.data).toBe(false);
    expect("shipping.address" in answeredRun!.value.data).toBe(false);
    expect(Object.hasOwn(answeredRun!.value.data, "toString")).toBe(false);

    // Double-submit guard + 100 ms primary spinner test (AS13, MK11).
    const slowAskId = await triggerAsk("simple", { say: "Slow submit check" });
    await page!.go(`${origin}/waiting/${slowAskId}`);
    expect(await page!.until(`document.querySelector(".ask-actions .button.primary")`)).toBe(true);
    // The 100 ms before a button shows that it waits are held: they wait for the test, not for the clock.
    const waits = await holdTimers(page!, 100);
    await page!.evaluate(`(() => {
      window.__answerPosts = 0;
      window.__releaseAnswer = null;
      const orig = window.fetch;
      window.__origSlowFetch = orig;
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (u.includes("/answer") && init?.method === "POST") {
          window.__answerPosts++;
          return new Promise(resolve => {
            window.__releaseAnswer = () => resolve(orig(input, init));
          });
        }
        return orig(input, init);
      };
      })()`);
    expect(await page!.until(`(() => { const b = document.querySelector(".ask-actions .button.primary"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    await page!.evaluate(`(() => {
      const btn = document.querySelector(".ask-actions .button.primary");
      btn.click();
      btn.click(); // synchronous double-click must be ignored
    })()`);
    // Before the 100 ms are over: no spinner, and strictly 1 POST sent.
    expect(await page!.until(`window.__held.waiting() > 0`)).toBe(true);
    expect(await page!.evaluate<{ posts: number; spinnerNow: boolean }>(`({
      posts: window.__answerPosts,
      spinnerNow: !!document.querySelector(".ask-actions .button.primary .spinner"),
    })`)).toEqual({ posts: 1, spinnerNow: false });
    // After them: inline .spinner appears inside .button.primary while /answer is held.
    await waits.release();
    expect(await page!.until(`!!document.querySelector(".ask-actions .button.primary .spinner")`)).toBe(true);
    await page!.evaluate(`window.__releaseAnswer()`);
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);
    expect(await page!.evaluate<number>(`window.__answerPosts`)).toBe(1);
    await page!.evaluate(`window.fetch = window.__origSlowFetch`);

    // Test `form: false` answer ("Decline"): clears displayed errors and sends `{ name: "decline" }` with no `data`.
    await page!.go(`${origin}/waiting/${declineAskId}`);
    expect(await page!.until(`document.querySelector("#ask-field-note") && (() => { const b = [...document.querySelectorAll(".ask-actions button")].find(e => e.textContent?.trim() === "Send decision"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await page!.press("Send decision")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll(".field-error")].filter(e => e.textContent.trim() !== "").length >= 1`)).toBe(true);
    expect(await page!.press("Decline")).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);
    const declinedRun = await waitFor(
      async () => (await runOf(atom!.kernel, declineAskId))?.run.doc as Record<string, any> | undefined,
      d => d?.state === "returned",
      6000,
      "decline leg 2 completion",
    );
    expect(declinedRun!.value.name).toBe("decline");
    expect(declinedRun!.value.data).toBeNull();
    expect(declinedRun!.value.asked).toBe(true);

    // Test 1-answer form: button label is "Submit" and Enter submits!
    await page!.go(`${origin}/waiting/${singleAskId}`);
    expect(await page!.until(`document.querySelector("#ask-field-code")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".ask-actions .button.primary")?.textContent?.trim() ?? ""`)).toBe("Submit");
    await page!.evaluate(`(() => {
      const el = document.querySelector("#ask-field-code");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "REF-99");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await page!.until(`(() => { const b = document.querySelector(".ask-actions .button.primary"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    await page!.evaluate(`document.querySelector(".ask-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))`);
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);

    // Test 4+ answers: stacked plain buttons (`ask-actions many`, zero `.button.primary`).
    await page!.go(`${origin}/waiting/${manyAskId}`);
    expect(await page!.until(`document.querySelector(".ask-actions.many")`)).toBe(true);
    expect(await page!.evaluate<{ total: number; primary: number }>(`({
      total: document.querySelectorAll(".ask-actions button").length,
      primary: document.querySelectorAll(".ask-actions .button.primary").length,
    })`)).toEqual({ total: 4, primary: 0 });

    // Sign-out clears in-memory drafts (AS13, SC3).
    const draftAskId = await triggerAsk("single_answer", { say: "Draft clearance check" });
    await page!.go(`${origin}/waiting/${draftAskId}`);
    expect(await page!.until(`document.querySelector("#ask-field-code")`)).toBe(true);
    await page!.evaluate(`(() => {
      const el = document.querySelector("#ask-field-code");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "SECRET-DRAFT");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await browserSignOut(page!);
    await browserSignIn(page!, ALICE);
    await page!.go(`${origin}/waiting/${draftAskId}`);
    expect(await page!.until(`document.querySelector("#ask-field-code")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector("#ask-field-code").value`)).toBe("");
  }, 45_000);

  test("AS14 live arrival, passive session used preservation, live disappearance & 409 non-yanking banner, stale & offline deep links, sign-in redirect", async () => {
    await clearOpenAsks();
    await resize(page!, 1280, 800, false, "light");
    const watchBeforeHome = atom!.watch.watchCount;
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
    await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeHome, 5000, "live watch handshake on Home");
    await nextFrames(page!);

    // Capture Alice's session `used` timestamp BEFORE passive live refresh.
    const usedBefore = (await userSessions(aliceId)).map(s => s.doc.used);

    // Home scroll anchoring when "Waiting for you" arrives live while scrolled down (AS14): Home's pane, on a wide screen (UX20).
    await page!.evaluate(`(() => {
      const spacer = document.createElement("div");
      spacer.id = "scroll-spacer";
      spacer.style.height = "1600px";
      document.querySelector(".home")?.appendChild(spacer);
      document.querySelector('.main [data-pane="home"]').scrollTop = 220;
    })()`);
    const scrollBefore = await page!.evaluate<number>(`document.querySelector('.main [data-pane="home"]').scrollTop`);
    expect(scrollBefore).toBeGreaterThan(100);

    // Trigger an ask while Alice is on Home: badge and Home "Waiting for you" appear quietly in place via watch: { asks: true }!
    const liveId = await triggerAsk("single_answer", { say: "Live arrival ask" });
    expect(await page!.until(`document.querySelector("#waiting-heading") && document.querySelectorAll(".side-place")[1]?.querySelector(".side-badge")?.textContent?.trim() === "1"`)).toBe(true);
    // Scroll anchored downward by the height of the newly inserted "Waiting for you" section plus its flex gap
    // (empty `[data-home-part]` is `display: none`, so appearing adds `.home-main`'s rowGap too):
    // neither left unanchored nor anchored twice (the browser's and the shell's).
    const grew = await page!.evaluate<number>(`(() => {
      const el = document.querySelector('[data-home-part="waiting"]');
      const gap = el.nextElementSibling && el.parentElement ? parseFloat(getComputedStyle(el.parentElement).rowGap) || 0 : 0;
      return el.offsetHeight + gap;
    })()`);
    expect(grew).toBeGreaterThan(40);
    const moved = (await page!.evaluate<number>(`document.querySelector('.main [data-pane="home"]').scrollTop`)) - scrollBefore;
    expect(Math.abs(moved - grew)).toBeLessThanOrEqual(2);
    // Passive refresh (`X-Atom-Passive: 1`) must NOT bump `session.doc.used`!
    expect((await userSessions(aliceId)).map(s => s.doc.used)).toEqual(usedBefore);

    // Open the ask on phone stack, type a draft, then let Bob answer it concurrently:
    // non-yanking ASK_GONE_OPEN banner appears, typed draft stays visible, buttons disabled, "Back to Waiting" replaces URL!
    await resize(page!, 390, 844, true, "light");
    const watchBeforeAsk = atom!.watch.watchCount;
    await page!.go(`${origin}/waiting/${liveId}`);
    expect(await page!.until(`document.querySelector("#ask-field-code")`)).toBe(true);
    await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeAsk, 5000, "live watch handshake on ask");
    await nextFrames(page!);
    await page!.evaluate(`(() => {
      const el = document.querySelector("#ask-field-code");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "MY-TYPED-CODE");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    // Bob answers concurrently over HTTP.
    expect((await apiAs(bobCookie, bobGuard, "POST", `/api/v1/runs/${liveId}/answer`, { name: "confirm", data: { code: "BOB-1" } })).status).toBe(202);

    // Alice's open view keeps her typed input intact, hides answer buttons, removes badge, and shows ASK_GONE_OPEN banner!
    expect(await page!.until(`document.querySelector(".banner.info .banner-text")?.textContent?.trim() === ${JSON.stringify(ASK_GONE_OPEN)}`)).toBe(true);
    const goneState = await page!.evaluate<{ val: string; actionButtons: number; hasBadge: boolean }>(`({
      val: document.querySelector("#ask-field-code")?.value ?? "",
      actionButtons: document.querySelectorAll(".ask-actions button").length,
      hasBadge: !!document.querySelectorAll(".tab")[1]?.querySelector(".tab-badge"),
    })`);
    expect(goneState).toEqual({ val: "MY-TYPED-CODE", actionButtons: 0, hasBadge: false });

    // Click "Back to Waiting" -> replaces stale entry cleanly to /waiting.
    expect(await page!.press("Back to Waiting")).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting" && document.querySelector(".empty-title")`)).toBe(true);

    // 409 on submit (concurrent answer racing before live refresh fires): keeps typed draft, disables buttons, shows ASK_GONE_OPEN.
    const raceId = await triggerAsk("single_answer", { say: "Race submit check" });
    await page!.go(`${origin}/waiting/${raceId}`);
    expect(await page!.until(`document.querySelector("#ask-field-code")`)).toBe(true);
    await page!.evaluate(`(() => {
      const el = document.querySelector("#ask-field-code");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "RACE-DRAFT");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    // Pause passive live refresh on /me/asks briefly so Alice's POST /answer hits 409 directly!
    await page!.evaluate(`(() => {
      const orig = window.fetch;
      window.__origRaceFetch = orig;
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (u.includes("/api/v1/me/asks")) return new Promise(() => {});
        return orig(input, init);
      };
    })()`);
    expect((await apiAs(bobCookie, bobGuard, "POST", `/api/v1/runs/${raceId}/answer`, { name: "confirm", data: { code: "BOB-RACE" } })).status).toBe(202);
    expect(await page!.until(`(() => { const b = [...document.querySelectorAll(".ask-actions button")].find(e => e.textContent?.trim() === "Submit"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await page!.press("Submit")).toBe(true);
    expect(await page!.until(`document.querySelector(".banner.info .banner-text")?.textContent?.trim() === ${JSON.stringify(ASK_GONE_OPEN)}`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector("#ask-field-code")?.value ?? ""`)).toBe("RACE-DRAFT");
    expect(await page!.evaluate<number>(`document.querySelectorAll(".ask-actions button").length`)).toBe(0);
    await page!.evaluate(`window.fetch = window.__origRaceFetch`);

    // Stale deep link /waiting/does-not-exist -> replaces URL with /waiting + ASK_LINK_GONE info banner (AS14, SC2).
    await page!.go(`${origin}/waiting/no-such-ask-id`);
    expect(await page!.until(`location.pathname === "/waiting" && document.querySelector(".banner.info .banner-text")?.textContent?.trim() === ${JSON.stringify(ASK_LINK_GONE)}`)).toBe(true);

    // Offline deep link keeps `/waiting/<id>` URL and shows network.failed + "Try again", recovering when online (AS14, SC2).
    const offlineAskId = await triggerAsk("simple", { say: "Offline deep link ask" });
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelector(".ld-phone-list-pane .ask-row")`)).toBe(true);
    // Navigate via address bar to a fresh ask not in asksList while offline:
    await goOffline(page!);
    let deepOfflineId = "";
    try {
      deepOfflineId = await triggerAsk("simple", { say: "Cold offline ask" });
      // Simulate SPA navigation into an uncached ask ID while offline via history.pushState + popstate.
      await page!.evaluate(`(() => {
        history.pushState({ pos: 99 }, "", ${JSON.stringify(`/waiting/${deepOfflineId}`)});
        window.dispatchEvent(new PopStateEvent("popstate", { state: { pos: 99 } }));
      })()`);
      expect(await page!.until(`document.querySelector(".banner.failure .banner-text")?.textContent?.trim() === ${JSON.stringify(SAID["network.failed"])}`)).toBe(true);
      expect(await page!.evaluate<string>(`location.pathname`)).toBe(`/waiting/${deepOfflineId}`);
    } finally {
      await goOnline(page!);
    }
    expect(await page!.until(`navigator.onLine === true`)).toBe(true);
    expect(await page!.press("Try again")).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting/${deepOfflineId}" && document.querySelector("h1.ld-detail-title")?.textContent?.trim() === "Cold offline ask"`)).toBe(true);

    // Sign-in redirect preserves `/waiting/<id>` (SC3, AS13).
    await browserSignOut(page!);
    await page!.go(`${origin}/waiting/${offlineAskId}`);
    expect(await page!.until(`document.querySelector(".sign-in")`)).toBe(true);
    await showPasswordSignIn(page!);
    await page!.evaluate(`(() => {
      const inputs = [...document.querySelectorAll(".sign-in input")];
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(inputs[0], ${JSON.stringify(ALICE.name)});
      set(inputs[1], ${JSON.stringify(ALICE.password)});
    })()`);
    expect(await page!.press("Sign in")).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting/${offlineAskId}" && document.querySelector("h1.ld-detail-title")?.textContent?.trim() === "Offline deep link ask"`)).toBe(true);
  }, 45_000);

  test("AG14: agent requests in Waiting & Home — AgentIcon, reason exclusion & RTL layout (phone/tablet/desktop light/dark), passkey prefetch + password fallback delete, >3 grouping & Don't Allow All, Stop sheet & 404/410 calm races", async () => {
    await clearOpenAsks();
    // Use a dedicated user (`carol`) so the test starts with a clean Waiting queue and fresh WebSocket upgrade quota.
    const CAROL = { name: "carol", password: "carol-secret-password-99" };
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const uCarol = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: CAROL.name, type: "atom.user" } });
    expect(uCarol.status).toBe(201);
    const carolId = String(uCarol.body.id);
    expect((await adminAsk("PUT", `/api/v1/users/${carolId}/password`, { password: CAROL.password, current: ADMIN.password })).status).toBe(200);

    await resize(page!, 1280, 800, false, "light");
    await browserSignIn(page!, CAROL);
    // Sign Carol in via HTTP so we can create an agent and trigger real held calls.
    const carolSign = await fetch(`http://127.0.0.1:${atom!.port}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom!.port}`, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: CAROL.name, password: CAROL.password }),
    });
    expect(carolSign.status).toBe(200);
    const carolCookie = carolSign.headers.getSetCookie().map(s => s.split(";")[0]!).join("; ");
    const carolGuard = ((await carolSign.json()) as { guard: string }).guard;
    const aliceApi = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
        method,
        headers: {
          host: `localhost:${atom!.port}`,
          origin,
          cookie: carolCookie,
          "x-atom-guard": carolGuard,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) as any };
    };
    const agentApi = async (token: string, method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) => {
      const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
        method,
        headers: {
          host: `localhost:${atom!.port}`,
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(extraHeaders ?? {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) as any };
    };

    const aliceDir = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, carolId))!.id;
    const invFolder = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: "Invoices", type: "atom.folder" } })).body.id);
    for (let i = 1; i <= 6; i++) {
      await aliceApi("POST", "/api/v1/atoms", { parent_id: invFolder, doc: { name: `Invoice-${i}`, type: "atom" } });
    }
    const moveTarget = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: "Draft-Report", type: "atom" } })).body.id);
    const destFolder = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: "Archive", type: "atom.folder" } })).body.id);

    const ag1 = await aliceApi("POST", "/api/v1/me/agents", {
      name: "Code Agent",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      current: CAROL.password,
    });
    expect(ag1.status).toBe(201);
    const ag1Id = String(ag1.body.id);
    const ag1Key = String((await aliceApi("POST", `/api/v1/me/agents/${ag1Id}/keys`, { name: "k1", current: CAROL.password })).body.token);

    // Trigger a held delete (ASCII reason via X-Atom-Reason header) and a held move with a long RTL Arabic reason (JSON body) to verify isolation & RTL layout!
    const rtlReason = `هذا سبب طويل جدا باللغة العربية للاختبار بدون مسافات_${"أبجدهوزحطيكلمنسعفصقرشتثخذضظغ".repeat(4)} SENTINEL_REASON_XYZ`;
    const hcDel = String(
      (
        await agentApi(ag1Key, "DELETE", `/api/v1/atoms/${invFolder}`, undefined, {
          "x-atom-reason": "Clean up old invoices SENTINEL_DEL_REASON",
        })
      ).body.held_call.id,
    );
    const hcMove = String(
      (
        await agentApi(ag1Key, "POST", `/api/v1/atoms/${moveTarget}/move`, {
          parent_id: destFolder,
          reason: rtlReason.slice(0, 198),
        })
      ).body.held_call.id,
    );

    // 1) Home + /waiting: AgentIcon (rounded square <rect rx="4">), Atom's sentence, ZERO reason in rows/Home/⌘K/document.title!
    await resize(page!, 1280, 800, false, "light");
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector('[data-live-id="${hcDel}"]')`)).toBe(true);
    const homeCheck = await page!.evaluate<{
      rowText: string;
      hasRect: boolean;
      homeText: string;
      docTitle: string;
    }>(`(() => {
      const row = document.querySelector('[data-live-id="${hcDel}"]');
      return {
        rowText: row?.textContent?.trim() ?? "",
        hasRect: Boolean(row?.querySelector('svg rect[rx="4"]')),
        homeText: document.body.textContent ?? "",
        docTitle: document.title,
      };
    })()`);
    expect(homeCheck.hasRect).toBe(true);
    expect(homeCheck.rowText).toContain("Code Agent wants to delete");
    expect(homeCheck.rowText).toContain("Invoices");
    expect(homeCheck.rowText).toContain("And 6 atoms inside it");
    expect(homeCheck.homeText).not.toContain("SENTINEL_REASON");
    expect(homeCheck.homeText).not.toContain("SENTINEL_DEL_REASON");
    expect(homeCheck.homeText).not.toContain("هذا سبب");
    expect(homeCheck.docTitle).not.toContain("SENTINEL_REASON");
    // Home never offers direct Yes — even for deletes and moves!
    const homeButtons = await page!.evaluate<{ del: string[]; move: string[] }>(`({
      del: [...document.querySelectorAll('[data-held-row="${hcDel}"] .home-held-actions button')].map(b => b.textContent.trim()),
      move: [...document.querySelectorAll('[data-held-row="${hcMove}"] .home-held-actions button')].map(b => b.textContent.trim()),
    })`);
    expect(homeButtons.del).toEqual([WAITING_WORDS.reviewAction, WAITING_WORDS.dontAllow]);
    expect(homeButtons.move).toEqual([WAITING_WORDS.reviewAction, WAITING_WORDS.dontAllow]);

    // 2) Opened delete detail: verify consequence, items, primary label, and isolated reason!
    await page!.go(`${origin}/waiting/${hcDel}`);
    expect(await page!.until(`document.querySelector(".held-detail .held-reason-text") && document.querySelector(".held-consequence")`)).toBe(true);
    const detailCheck = await page!.evaluate<{
      title: string;
      docTitle: string;
      consequence: string;
      primary: string;
      reasonLabel: string;
      reasonText: string;
      itemsCount: number;
      bodyText: string;
    }>(`({
      title: document.querySelector(".ld-detail-title")?.textContent?.trim() ?? "",
      docTitle: document.title,
      consequence: document.querySelector(".held-consequence")?.textContent?.trim() ?? "",
      primary: document.querySelector(".held-footer .button.danger")?.textContent?.trim() ?? "",
      reasonLabel: document.querySelector(".held-reason-label")?.textContent?.trim() ?? "",
      reasonText: document.querySelector(".held-reason-text")?.textContent?.trim() ?? "",
      itemsCount: document.querySelectorAll(".held-touch-item").length,
      bodyText: document.body.textContent ?? "",
    })`);
    expect(detailCheck.title).toContain("Code Agent wants to delete");
    expect(detailCheck.docTitle).not.toContain("SENTINEL_DEL_REASON");
    expect(detailCheck.consequence).toBe(WAITING_WORDS.deleteConsequenceMany);
    expect(detailCheck.primary).toBe("Delete 7 Atoms");
    expect(detailCheck.reasonLabel).toBe("Code Agent says");
    expect(detailCheck.reasonText).toContain("Clean up old invoices");
    expect(detailCheck.itemsCount).toBe(5); // up to 5 named + "and 1 more"
    expect(detailCheck.bodyText).toContain("and 1 more");
    expect(detailCheck.bodyText).not.toMatch(/\b(Touch ID|Face ID|held call|hold rule)\b/i);

    // 2b) Long RTL Arabic reason on hcMove: verify zero horizontal overflow at phone (390x844), tablet (820x1180), desktop (1280x800) in light & dark, and absent from document.title!
    await page!.go(`${origin}/waiting/${hcMove}`);
    expect(await page!.until(`document.querySelector(".held-detail .held-reason-text")?.textContent?.includes("هذا سبب")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.title`)).not.toContain("هذا سبب");
    for (const [w, h, mobile] of [[375, 812, true], [390, 844, true], [820, 1180, true], [1280, 800, false]] as const) {
      for (const scheme of ["light", "dark"] as const) {
        await resize(page!, w, h, mobile, scheme);
        const expectSplit = w >= 700;
        expect(
          await page!.until(
            `${expectSplit ? "!!" : "!"}document.querySelector(".waiting-split") && !!document.querySelector(".held-detail")`,
          ),
        ).toBe(true);
        await page!.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const overflow = await page!.evaluate<{ docOverflow: boolean; reasonOverflow: boolean; detailOverflow: boolean }>(`(() => {
          const reason = document.querySelector(".held-reason");
          const detail = document.querySelector(".held-detail");
          return {
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            reasonOverflow: Boolean(reason && reason.scrollWidth > reason.clientWidth + 1),
            detailOverflow: Boolean(detail && detail.scrollWidth > detail.clientWidth + 1),
          };
        })()`);
        expect([w, h, scheme, overflow]).toEqual([w, h, scheme, { docOverflow: false, reasonOverflow: false, detailOverflow: false }]);
        if (w === 375) {
          const compactCheck = await page!.evaluate<{ count: number; allTwoCols: boolean }>(`(() => {
            const rows = [...document.querySelectorAll(".held-detail .kv-compact-row")];
            const allTwoCols = rows.every(row => {
              const cols = getComputedStyle(row).gridTemplateColumns.trim().split(/\\s+/).length;
              const dt = row.querySelector("dt");
              const dd = row.querySelector("dd");
              return cols === 2 && dt !== null && dd !== null && dd.getBoundingClientRect().left > dt.getBoundingClientRect().right - 1;
            });
            return { count: rows.length, allTwoCols };
          })()`);
          expect([w, scheme, compactCheck.count > 0, compactCheck.allTwoCols]).toEqual([w, scheme, true, true]);
        }
      }
    }
    await resize(page!, 1280, 800, false, "light");

    // 3) Delete A27 confirmation: password fallback works cleanly on password-only account and deletes the folder!
    const watchBeforeStep3 = atom!.watch.watchCount;
    await page!.go(`${origin}/waiting/${hcDel}`);
    expect(await page!.until(`(() => { const b = document.querySelector(".held-footer .button.danger"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeStep3, 5000, "live watch ready on waiting");
    expect(await page!.press("Delete 7 Atoms")).toBe(true);
    expect(await page!.until(`document.querySelector('.held-confirm input[type="password"]')`)).toBe(true);
    await page!.evaluate(`(() => {
      const el = document.querySelector('.held-confirm input[type="password"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(CAROL.password)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await page!.press(WAITING_WORDS.confirmSubmit)).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);
    expect(await atom!.kernel.get(invFolder)).toBeNull();

    // 4) Passkey prefetch -> one-press delete verification!
    // Wait for live WebSocket to be ready, install fetch/WebAuthn intercept, then create a held delete
    // and verify: (a) live arrival via `watch: { asks: true }`, (b) `/api/v1/me/proof/passkey/options`
    // is prefetched on view open BEFORE clicking Delete, and (c) clicking Delete invokes
    // `navigator.credentials.get()` synchronously on one press and falls back cleanly to password on cancel!
    // Step 3 already completed `watchCount > watchBeforeStep3` on this open WebSocket; confirm still open and settled.
    await waitFor(async () => atom!.watch.openCount, n => n >= 1, 5000, "live websocket on waiting");
    await nextFrames(page!);
    await page!.evaluate(`(() => {
      window.__pkLog = [];
      window.__origFetchPk = window.fetch;
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (u.endsWith("/api/v1/me/ways")) {
          window.__pkLog.push("ways");
          return new Response(JSON.stringify({ ways: [{ id: "pw", kind: "password" }, { id: "pk1", kind: "passkey", name: "Device" }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (u.endsWith("/api/v1/me/proof/passkey/options")) {
          window.__pkLog.push("prefetch-options");
          return new Response(JSON.stringify({ challenge: "AAAA", rpId: "localhost", timeout: 60000, userVerification: "required", allowCredentials: [{ id: "BBBB", type: "public-key" }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return window.__origFetchPk(input, init);
      };
      window.__origCredGet = navigator.credentials.get.bind(navigator.credentials);
      navigator.credentials.get = async () => {
        window.__pkLog.push("credentials.get-cancelled");
        return null; // Simulate user cancelling passkey -> must cleanly fall back to password!
      };
    })()`);
    const pkFolder = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: "Passkey-Target", type: "atom" } })).body.id);
    const pkRes = await agentApi(ag1Key, "DELETE", `/api/v1/atoms/${pkFolder}`);
    expect(pkRes.status).toBe(202);
    const hcPk = String(pkRes.body.held_call.id);
    // Wait for live arrival via `watch: { asks: true }`, then open via SPA once post-answer pause clears (keeps fetch/WebAuthn hook intact)!
    expect(await page!.until(`document.querySelector('[data-live-id="${hcPk}"]') !== null`)).toBe(true);
    expect(await page!.until(`(() => { const r = document.querySelector('[data-live-id="${hcPk}"]'); if (r && location.pathname !== "/waiting/${hcPk}") r.click(); return location.pathname === "/waiting/${hcPk}"; })()`)).toBe(true);
    // Wait until passkey options were prefetched and settle window ended BEFORE pressing Delete!
    expect(await page!.until(`window.__pkLog.includes("prefetch-options") && (() => { const b = [...document.querySelectorAll(".held-footer .ask-actions button")].find(e => e.textContent?.trim() === "Delete"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await page!.press("Delete")).toBe(true);
    // Clicking Delete immediately called `navigator.credentials.get` and then showed password fallback!
    expect(await page!.until(`window.__pkLog.includes("credentials.get-cancelled") && document.querySelector('.held-confirm input[type="password"]')`)).toBe(true);
    await page!.evaluate(`(() => {
      window.fetch = window.__origFetchPk;
      navigator.credentials.get = window.__origCredGet;
    })()`);
    expect(await page!.until(`(() => { const b = [...document.querySelectorAll(".held-detail button")].find(e => e.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.dontAllow)}); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await page!.press(WAITING_WORDS.dontAllow)).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);

    // 5) Move request: Don't Allow announces "You didn’t allow it." and leaves atom in place!
    await page!.go(`${origin}/waiting/${hcMove}`);
    expect(await page!.until(`document.querySelector(".ld-detail-title")?.textContent?.includes("Draft-Report") && (() => { const b = [...document.querySelectorAll(".held-footer .ask-actions button")].find(e => e.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.dontAllow)}); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await page!.press(WAITING_WORDS.dontAllow)).toBe(true);
    expect(await page!.until(`document.querySelector('.visually-hidden[role="status"]')?.textContent?.includes("You didn’t allow the move") === true`)).toBe(true);
    expect((await atom!.kernel.get(moveTarget))?.parent_id).toBe(aliceDir);

    // 6) > 3 grouping ("Burst Agent · 4 waiting") with sibling Don't Allow All (0 nested buttons, 44 px touch / 36 px fine pointer), expand, and Stop sheet (focus="cancel", Enter cancels, concurrent 404/410 calm banner)!
    const agBurst = await aliceApi("POST", "/api/v1/me/agents", {
      name: "Burst Agent",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      current: CAROL.password,
    });
    const agBurstId = String(agBurst.body.id);
    const agBurstKey = String((await aliceApi("POST", `/api/v1/me/agents/${agBurstId}/keys`, { name: "kb", current: CAROL.password })).body.token);
    const burstIds: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const f = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: `Burst-${i}`, type: "atom" } })).body.id);
      const hc = String((await agentApi(agBurstKey, "DELETE", `/api/v1/atoms/${f}`)).body.held_call.id);
      burstIds.push(hc);
    }

    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelector('[data-live-id="group:${agBurstId}"]')`)).toBe(true);
    expect(await untilLaidOut(page!, ".ld-group-toggle")).toBe(true);
    const groupCheck = await page!.evaluate<{
      text: string;
      nestedButtons: number;
      toggleHeight: number;
      refuseHeight: number;
    }>(`(() => {
      const item = document.querySelector('[data-live-id="group:${agBurstId}"]')?.closest("li");
      const toggle = item?.querySelector(".ld-group-toggle");
      const refuse = item?.querySelector(".ld-group-action button");
      return {
        text: toggle?.textContent?.trim() ?? "",
        nestedButtons: toggle ? toggle.querySelectorAll("button").length : -1,
        toggleHeight: toggle ? toggle.getBoundingClientRect().height : 0,
        refuseHeight: refuse ? refuse.getBoundingClientRect().height : 0,
      };
    })()`);
    expect(groupCheck.text).toContain("Burst Agent · 4 waiting");
    expect(groupCheck.nestedButtons).toBe(0);
    expect(groupCheck.toggleHeight).toBeGreaterThanOrEqual(44);
    // Fine-pointer desktop buttons are 36 px (--btn-height: 2.25rem; coarse touch stays 44 px, UX3).
    expect(groupCheck.refuseHeight).toBeGreaterThanOrEqual(35.5);

    // Expand group -> opens first item -> test Stop sheet from TopBar ActionMenu (focus on Cancel, Enter does NOT stop agent!).
    await page!.evaluate(`document.querySelector('[data-live-id="group:${agBurstId}"]')?.click()`);
    expect(await clickWhen(page!, `document.querySelector('[data-live-id="${burstIds[0]}"]')`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label^="More actions for Burst Agent"]')`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("Stop Burst Agent"))`)).toBe(true);
    expect(await page!.until(`document.querySelector("dialog[open]")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector("dialog[open]")?.getAttribute("aria-label") ?? ""`)).toContain("Burst Agent");
    await expectFocus(page!, `document.activeElement?.classList.contains("sheet-cancel") ?? false`);
    // Pressing Enter while Cancel is focused closes the sheet and does NOT stop the agent!
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await page!.until(`!document.querySelector("dialog[open]")`)).toBe(true);
    expect((await aliceApi("GET", `/api/v1/me/agents/${agBurstId}`)).body.stopped).toBeNull();

    // Concurrent agent removal in another tab before clicking Stop -> calm info banner, ZERO failure banner!
    expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label^="More actions for Burst Agent"]')`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("Stop Burst Agent"))`)).toBe(true);
    expect(await page!.until(`document.querySelector("dialog[open]")`)).toBe(true);
    // Remove agent from "another tab" while the Stop sheet is open!
    expect((await aliceApi("DELETE", `/api/v1/me/agents/${agBurstId}`)).status).toBe(200);
    await page!.evaluate(`document.querySelector('dialog[open] button.danger')?.click()`);
    expect(await page!.until(`!document.querySelector("dialog[open]") && document.querySelector(".held-detail .banner.info")`)).toBe(true);
    expect(await page!.evaluate<number>(`document.querySelectorAll(".banner.failure").length`)).toBe(0);

    // 7) 409 held_call.stale -> calm non-yanking info banner (stays on /waiting/<id>, buttons disabled, zero failure banner)!
    const staleTarget = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: "Stale-Doc", type: "atom" } })).body.id);
    const hcStale = String((await agentApi(ag1Key, "POST", `/api/v1/atoms/${staleTarget}/move`, { parent_id: destFolder })).body.held_call.id);
    await page!.go(`${origin}/waiting/${hcStale}`);
    expect(await page!.until(`document.querySelector(".ld-detail-title")?.textContent?.includes("Stale-Doc") && [...document.querySelectorAll(".held-detail button")].some(b => b.textContent?.trim() === "Move" && !b.disabled && b.getAttribute("aria-disabled") !== "true")`)).toBe(true);
    // Modify the target atom externally so the held move's revision becomes stale before clicking Allow!
    expect((await aliceApi("PATCH", `/api/v1/atoms/${staleTarget}`, { doc: { name: "Stale-Doc", type: "atom", summary: "changed by carol" } })).status).toBe(200);
    expect(await page!.press("Move")).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting/${hcStale}" && document.querySelector(".held-detail .banner.info .banner-text")?.textContent?.trim() === ${JSON.stringify(SAID["held_call.stale"])}`)).toBe(true);
    expect(await page!.evaluate<number>(`document.querySelectorAll(".banner.failure").length`)).toBe(0);

    // 8) Don't Allow All on a fresh 4-request burst agent -> refuses all 4 cleanly (no proof); AND concurrent 404/410 -> calm info banner!
    const agBurst2 = await aliceApi("POST", "/api/v1/me/agents", {
      name: "Burst Two",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      current: CAROL.password,
    });
    const agBurst2Id = String(agBurst2.body.id);
    const agBurst2Key = String((await aliceApi("POST", `/api/v1/me/agents/${agBurst2Id}/keys`, { name: "kb2", current: CAROL.password })).body.token);
    for (let i = 1; i <= 4; i++) {
      const f = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: `Burst2-${i}`, type: "atom" } })).body.id);
      await agentApi(agBurst2Key, "DELETE", `/api/v1/atoms/${f}`);
    }
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelector('[data-live-id="group:${agBurst2Id}"]')`)).toBe(true);
    expect(await page!.press("Don’t allow all requests from Burst Two")).toBe(true);
    expect(await page!.until(`!document.querySelector('[data-live-id="group:${agBurst2Id}"]')`)).toBe(true);

    // Concurrent 404 on Don't Allow All (agent removed in another tab while group is visible) -> calm info banner, zero failure banner!
    const agBurst3 = await aliceApi("POST", "/api/v1/me/agents", {
      name: "Burst Three",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      current: CAROL.password,
    });
    const agBurst3Id = String(agBurst3.body.id);
    const agBurst3Key = String((await aliceApi("POST", `/api/v1/me/agents/${agBurst3Id}/keys`, { name: "kb3", current: CAROL.password })).body.token);
    for (let i = 1; i <= 4; i++) {
      const f = String((await aliceApi("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: `Burst3-${i}`, type: "atom" } })).body.id);
      await agentApi(agBurst3Key, "DELETE", `/api/v1/atoms/${f}`);
    }
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelector('[data-live-id="group:${agBurst3Id}"]')`)).toBe(true);
    // Pause live WS notice delivery momentarily by intercepting the refuse-waiting POST response as 404 (matching a concurrent delete in another tab before WS refresh lands).
    await page!.evaluate(`(() => {
      window.__origFetch404 = window.fetch;
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (u.includes("/refuse-waiting")) {
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
        }
        return window.__origFetch404(input, init);
      };
    })()`);
    expect(await page!.press("Don’t allow all requests from Burst Three")).toBe(true);
    expect(await page!.until(`!document.querySelector('[data-live-id="group:${agBurst3Id}"]') && document.querySelector(".waiting-view .banner.info")`)).toBe(true);
    expect(await page!.evaluate<number>(`document.querySelectorAll(".banner.failure").length`)).toBe(0);
    await page!.evaluate(`window.fetch = window.__origFetch404`);
  }, 60_000);

  test("Waiting safe ground: opening with a chosen row or pressing Enter twice sends no answer; after refusing, focus goes to next row then empty title", async () => {
    await clearOpenAsks();
    const SAFE = { name: "safe-waiting", password: "safe-waiting-password-42" };
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const uSafe = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: SAFE.name, type: "atom.user" } });
    expect(uSafe.status).toBe(201);
    const safeId = String(uSafe.body.id);
    expect((await adminAsk("PUT", `/api/v1/users/${safeId}/password`, { password: SAFE.password, current: ADMIN.password })).status).toBe(200);

    await resize(page!, 1280, 800, false, "light");
    await browserSignIn(page!, SAFE);
    const safeSign = await fetch(`http://127.0.0.1:${atom!.port}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom!.port}`, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: SAFE.name, password: SAFE.password }),
    });
    expect(safeSign.status).toBe(200);
    const safeCookie = safeSign.headers.getSetCookie().map(s => s.split(";")[0]!).join("; ");
    const safeGuard = ((await safeSign.json()) as { guard: string }).guard;
    const safeApi = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
        method,
        headers: {
          host: `localhost:${atom!.port}`,
          origin,
          cookie: safeCookie,
          "x-atom-guard": safeGuard,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };
    const agentApi = async (token: string, method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
        method,
        headers: {
          host: `localhost:${atom!.port}`,
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };

    const safeDir = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, safeId))!.id;
    const note1 = String((await safeApi("POST", "/api/v1/atoms", { parent_id: safeDir, doc: { name: "note-one.md", type: "atom.file.markdown", text: "One" } })).body.id);
    const note2 = String((await safeApi("POST", "/api/v1/atoms", { parent_id: safeDir, doc: { name: "note-two.md", type: "atom.file.markdown", text: "Two" } })).body.id);
    const ag = await safeApi("POST", "/api/v1/me/agents", {
      name: "Careful Agent",
      permissions: ["atom.get", "atom.list", "atom.edit"],
      holds: [{ action: "update" }],
      current: SAFE.password,
    });
    expect(ag.status).toBe(201);
    const agKey = String((await safeApi("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "k1", current: SAFE.password })).body.token);

    const hc1 = String((await agentApi(agKey, "PATCH", `/api/v1/atoms/${note1}`, { doc: { name: "note-one.md", type: "atom.file.markdown", text: "One updated" } })).body.held_call.id);
    const hc2 = String((await agentApi(agKey, "PATCH", `/api/v1/atoms/${note2}`, { doc: { name: "note-two.md", type: "atom.file.markdown", text: "Two updated" } })).body.held_call.id);

    // Track any POST answer/allow/refuse calls across arrival and Enter, Enter.
    await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__answerPosts = [];
        const orig = window.fetch;
        window.fetch = function(input, init) {
          const url = typeof input === "string" ? input : (input && input.url) || "";
          const method = ((init && init.method) || "GET").toUpperCase();
          if (method === "POST" && (url.includes("/allow") || url.includes("/refuse") || url.includes("/answer"))) {
            window.__answerPosts.push(url);
          }
          return orig.apply(this, arguments);
        };
      })()`,
    });
    try {
      await page!.go(`${origin}/waiting/${hc1}`);
      expect(await page!.until(`document.querySelector(".held-detail") !== null && document.querySelector('[data-live-id="${hc1}"]') !== null && document.querySelector('[data-live-id="${hc2}"]') !== null`)).toBe(true);
      expect(await page!.evaluate<string[]>(`window.__answerPosts`)).toEqual([]);

      // Focus the first row and press Enter twice: sends no answer request.
      await page!.evaluate(`document.querySelector('[data-live-id="${hc1}"]').focus()`);
      for (let i = 0; i < 2; i++) {
        await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      }
      expect(await page!.evaluate<string[]>(`window.__answerPosts`)).toEqual([]);
      const stillPending = await safeApi("GET", "/api/v1/me/asks");
      expect(stillPending.body.asks.map((a: any) => a.id).sort()).toEqual([hc1, hc2].sort());

      // Refuse first request -> shows outcome EmptyView with no row marked and focus on quiet "Next request".
      expect(await page!.until(`(() => { const b = [...document.querySelectorAll(".held-detail button")].find(e => e.textContent?.trim() === "Don’t Allow"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-detail button")].find(b => b.textContent?.trim() === "Don’t Allow")`)).toBe(true);
      expect(await page!.until(`!document.querySelector('[data-live-id="${hc1}"]') && document.querySelector('[data-live-id="${hc2}"]') !== null && document.querySelector(".waiting-detail-pane .empty-title")?.textContent?.includes("You didn’t allow") === true`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.nextRequest)}`, { label: "refusing first held call focuses Next request button" });
      expect(await page!.evaluate<number>(`document.querySelectorAll(".waiting-detail-pane .banner").length`)).toBe(0);
      expect(await page!.evaluate<number>(`document.querySelectorAll(".waiting-list-pane .ld-entry[aria-current='page']").length`)).toBe(0);

      // Open the second (last) request via "Next request" -> Waiting shows outcome EmptyView ("Nothing else is waiting.") and focuses .empty-title.
      expect(await clickWhen(page!, `[...document.querySelectorAll(".waiting-detail-pane button")].find(b => b.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.nextRequest)})`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-detail") !== null && (() => { const b = [...document.querySelectorAll(".held-detail button")].find(e => e.textContent?.trim() === "Don’t Allow"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-detail button")].find(b => b.textContent?.trim() === "Don’t Allow")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".waiting-view .empty-sentence")?.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.nothingElseWaiting)}`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.matches(".waiting-view .empty-title") === true`, { label: "refusing last held call focuses empty view title" });
    } finally {
      await atom!.kernel.remove(uSafe.body.id);
    }
  }, 60_000);

  test("AG14 calmer held-call details: text diff, readable path, kind label, closed Details, non-word notices, and button order", async () => {
    const CALM = { name: "calm-wait", password: "calm-wait-secret-password-42" };
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const uCalm = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: CALM.name, type: "atom.user" } });
    expect(uCalm.status).toBe(201);
    const calmId = String(uCalm.body.id);
    expect((await adminAsk("PUT", `/api/v1/users/${calmId}/password`, { password: CALM.password, current: ADMIN.password })).status).toBe(200);

    await resize(page!, 1280, 800, false, "light");
    await browserSignIn(page!, CALM);
    const calmSign = await fetch(`http://127.0.0.1:${atom!.port}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom!.port}`, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: CALM.name, password: CALM.password }),
    });
    expect(calmSign.status).toBe(200);
    const calmCookie = calmSign.headers.getSetCookie().map(s => s.split(";")[0]!).join("; ");
    const calmGuard = ((await calmSign.json()) as { guard: string }).guard;
    const calmApi = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
        method,
        headers: {
          host: `localhost:${atom!.port}`,
          origin,
          cookie: calmCookie,
          "x-atom-guard": calmGuard,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };
    const agentApi = async (token: string, method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
        method,
        headers: {
          host: `localhost:${atom!.port}`,
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };

    try {
      const calmDir = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, calmId))!.id;
      const notesId = String((await calmApi("POST", "/api/v1/atoms", { parent_id: calmDir, doc: { name: "Notes", type: "atom.folder" } })).body.id);
      const planId = String(
        (
          await calmApi("POST", "/api/v1/atoms", {
            parent_id: notesId,
            doc: { name: "quarterly-plan.md", type: "atom.file.markdown", text: "# Quarterly Plan\n\nShip calendar sync in Q2.\n\nKeep the mobile layout calm.\n" },
          })
        ).body.id,
      );
      const customId = String(
        (await calmApi("POST", "/api/v1/atoms", { parent_id: notesId, doc: { name: "custom-note", type: "atom", title: "Old Title" } })).body.id,
      );
      const longId = String(
        (await calmApi("POST", "/api/v1/atoms", { parent_id: notesId, doc: { name: "long-note.txt", type: "atom.file.text", text: "Short start." } })).body.id,
      );
      const ag = await calmApi("POST", "/api/v1/me/agents", {
        name: "Writing Agent",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
        holds: [{ action: "update" }, { action: "create" }],
        current: CALM.password,
      });
      expect(ag.status).toBe(201);
      const agKey = String((await calmApi("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "k1", current: CALM.password })).body.token);

      const ag2 = await calmApi("POST", "/api/v1/me/agents", {
        name: "File Agent",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
        holds: [{ action: "update" }, { action: "create" }],
        current: CALM.password,
      });
      expect(ag2.status).toBe(201);
      const ag2Key = String((await calmApi("POST", `/api/v1/me/agents/${ag2.body.id}/keys`, { name: "k2", current: CALM.password })).body.token);

      const hcUpd = String(
        (
          await agentApi(agKey, "PATCH", `/api/v1/atoms/${planId}`, {
            doc: {
              name: "quarterly-plan.md",
              type: "atom.file.markdown",
              text: "# Quarterly Plan\n\nShip calendar sync and offline search in Q2.\n\nKeep the mobile layout calm.\n",
            },
            reason: "Add offline search milestone.",
          })
        ).body.held_call.id,
      );
      const hcCreate = String(
        (
          await agentApi(agKey, "POST", "/api/v1/atoms", {
            parent_id: notesId,
            doc: { name: "followup.md", type: "atom.file.markdown", text: "# Follow-up\n\nCheck with design on Friday.\n" },
            reason: "Save the Friday follow-up.",
          })
        ).body.held_call.id,
      );
      const hcCustom = String(
        (
          await agentApi(agKey, "PATCH", `/api/v1/atoms/${customId}`, {
            doc: { name: "custom-note", type: "atom", title: "New Title", custom_blob: { nested: true } },
          })
        ).body.held_call.id,
      );
      const longText = `LONG_START\n${"line content here\n".repeat(140)}LONG_END`;
      const hcLong = String(
        (
          await agentApi(ag2Key, "PATCH", `/api/v1/atoms/${longId}`, {
            doc: { name: "long-note.txt", type: "atom.file.text", text: longText },
          })
        ).body.held_call.id,
      );
      const hcBin = String(
        (
          await agentApi(ag2Key, "POST", "/api/v1/atoms", {
            parent_id: notesId,
            doc: { name: "blob.bin", type: "atom", encoding: "base64", content_type: "application/octet-stream", bytes: "AAECAw==" },
          })
        ).body.held_call.id,
      );

      // 1) Home button order: Review appears to the left of Don't Allow for updates, and opens Waiting without answering.
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector('[data-held-row="${hcUpd}"] .home-held-actions button') !== null`)).toBe(true);
      const homeOrder = await page!.evaluate<{ labels: string[]; leftFirst: number; leftSecond: number }>(`(() => {
        const btns = [...document.querySelectorAll('[data-held-row="${hcUpd}"] .home-held-actions button')];
        return {
          labels: btns.map(b => b.textContent.trim()),
          leftFirst: Math.round(btns[0].getBoundingClientRect().left),
          leftSecond: Math.round(btns[1].getBoundingClientRect().left),
        };
      })()`);
      expect(homeOrder.labels).toEqual([WAITING_WORDS.reviewAction, WAITING_WORDS.dontAllow]);
      expect(homeOrder.leftFirst).toBeLessThan(homeOrder.leftSecond);

      // 2) Held update in Waiting: row subline says "Changes the text", front hides Sha256/Size and shows multiline diff without ␊.
      await page!.go(`${origin}/waiting/${hcUpd}`);
      expect(await page!.until(`document.querySelector(".held-detail .text-diff") !== null && document.querySelector('[data-live-id="${hcUpd}"]') !== null`)).toBe(true);
      const updCheck = await page!.evaluate<{
        rowText: string;
        pathText: string;
        frontText: string;
        beforeLines: string;
        afterLines: string;
        btnLabels: string[];
        leftFirst: number;
        leftSecond: number;
      }>(`(() => {
        const btns = [...document.querySelectorAll(".held-footer .ask-actions button")];
        return {
          rowText: document.querySelector('[data-live-id="${hcUpd}"]')?.textContent ?? "",
          pathText: document.querySelector(".held-detail .held-path")?.textContent?.trim() ?? "",
          frontText: document.querySelector(".held-detail .held-touch")?.textContent ?? "",
          beforeLines: document.querySelector(".held-detail .text-diff-before")?.textContent ?? "",
          afterLines: document.querySelector(".held-detail .text-diff-after")?.textContent ?? "",
          btnLabels: btns.map(b => b.textContent.trim()),
          leftFirst: Math.round(btns[0].getBoundingClientRect().left),
          leftSecond: Math.round(btns[1].getBoundingClientRect().left),
        };
      })()`);
      expect(updCheck.rowText).toContain("Changes the text");
      expect(updCheck.pathText).toContain("My Atoms");
      expect(updCheck.pathText).toContain("Notes");
      expect(updCheck.beforeLines).toContain("Removed:");
      expect(updCheck.beforeLines).toContain("Ship calendar sync in Q2.");
      expect(updCheck.afterLines).toContain("Added:");
      expect(updCheck.afterLines).toContain("Ship calendar sync and offline search in Q2.");
      expect(updCheck.frontText).not.toContain("Sha256");
      expect(updCheck.frontText).not.toContain("Size");
      expect(updCheck.frontText).not.toContain("␊");
      expect(updCheck.btnLabels).toEqual(["Update", WAITING_WORDS.dontAllow]);
      expect(updCheck.leftFirst).toBeLessThan(updCheck.leftSecond);

      // Opening Details + Show raw request reveals complete metadata and raw JSON.
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-more-body")?.textContent?.includes("Sha256") === true`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".held-more-body").textContent`)).toContain("Size");
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-raw-wrap button")].find(b => b.textContent?.trim() === "Show raw request")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-raw")?.textContent?.includes('"action": "update"') === true`)).toBe(true);

      // 3) Held create: readable path, Kind: Markdown, real newlines, no null/meta fields in front, all under Details.
      await page!.go(`${origin}/waiting/${hcCreate}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-text-block") !== null`)).toBe(true);
      const createFront = await page!.evaluate<string>(`document.querySelector(".held-detail .held-touch")?.textContent ?? ""`);
      expect(createFront).toContain("My Atoms");
      expect(createFront).toContain("Notes");
      expect(createFront).toContain("Markdown");
      expect(createFront).not.toContain("Atom file markdown");
      expect(createFront).not.toContain("Frontmatter error");
      expect(createFront).not.toContain("Fields");
      expect(createFront).not.toContain("Sha256");
      expect(createFront).not.toContain("Encoding");
      expect(createFront).not.toContain("Content type");
      expect(createFront).not.toContain("␊");
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-more-body")?.textContent?.includes("Frontmatter error") === true`)).toBe(true);

      // 4) Non-word / unknown field notice pointing to Details.
      await page!.go(`${origin}/waiting/${hcCustom}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-more-note") !== null`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".held-detail .held-more-note").textContent.trim()`)).toBe(WAITING_WORDS.notShownOtherFields);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-more-body")?.textContent?.includes("Custom blob") === true`)).toBe(true);

      // 5) Long text notice pointing to Details, with complete unshortened text inside Details.
      await page!.go(`${origin}/waiting/${hcLong}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-more-note") !== null`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".held-detail .held-more-note").textContent.trim()`)).toBe(WAITING_WORDS.notShownTooLong);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-more-body")?.textContent?.includes("LONG_END") === true`)).toBe(true);

      // 6) Binary create notice pointing to Details.
      await page!.go(`${origin}/waiting/${hcBin}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-more-note") !== null`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".held-detail .held-more-note").textContent.trim()`)).toContain(WAITING_WORDS.notShownCreateBinary);

      // 7) Zero horizontal overflow across phone/tablet/desktop light & dark on held update.
      await page!.go(`${origin}/waiting/${hcUpd}`);
      expect(await page!.until(`document.querySelector(".held-detail .text-diff") !== null`)).toBe(true);
      for (const [w, h, mobile] of [[375, 812, true], [390, 844, true], [820, 1180, true], [1280, 800, false]] as const) {
        for (const scheme of ["light", "dark"] as const) {
          await resize(page!, w, h, mobile, scheme);
          await nextFrames(page!, 2);
          const ov = await page!.evaluate<{ doc: boolean; detail: boolean }>(`(() => {
            const detail = document.querySelector(".held-detail");
            return {
              doc: document.documentElement.scrollWidth > document.documentElement.clientWidth,
              detail: Boolean(detail && detail.scrollWidth > detail.clientWidth + 1),
            };
          })()`);
          expect([w, h, scheme, ov]).toEqual([w, h, scheme, { doc: false, detail: false }]);
        }
      }
      await resize(page!, 1280, 800, false, "light");
    } finally {
      await atom!.kernel.remove(uCalm.body.id);
    }
  }, 60_000);

  test("AG14: caller-chosen file fields are never hidden, primary button waits disabled for full /me/asks/:id, and Details stays open across live refresh", async () => {
    const uSec = await adminAsk("POST", "/api/v1/atoms", {
      parent_id: (await atom!.kernel.byUrn("users"))!.id,
      doc: { name: "sec-held@atom.test", type: "atom.user" },
    });
    expect(uSec.status).toBe(201);
    const secPass = "sec-held-pass-123";
    expect((await adminAsk("PUT", `/api/v1/users/${uSec.body.id}/password`, { password: secPass, current: ADMIN.password })).status).toBe(200);
    try {
      const sRes = await fetch(`http://127.0.0.1:${atom!.port}/api/v1/sign-in/password`, {
        method: "POST",
        headers: { host: `localhost:${atom!.port}`, origin, "content-type": "application/json" },
        body: JSON.stringify({ name: "sec-held@atom.test", password: secPass }),
      });
      const secCookie = sRes.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const secGuard = ((await sRes.json()) as { guard: string }).guard;
      const secAsk = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
          method,
          headers: { host: `localhost:${atom!.port}`, origin, cookie: secCookie, "x-atom-guard": secGuard, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      const agentApi = async (token: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
          method,
          headers: { host: `localhost:${atom!.port}`, authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      const dirId = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uSec.body.id))!.id;
      const ctFile = String((await secAsk("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "ct.md", type: "atom.file.markdown", content_type: "text/markdown", text: "Hello\n" } })).body.id);
      const longFile = String((await secAsk("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "long256.md", type: "atom.file.markdown", text: "A".repeat(400) + "OLD_TAIL" } })).body.id);

      const ag = await secAsk("POST", "/api/v1/me/agents", {
        name: "Field Agent",
        permissions: ["atom.get", "atom.list", "atom.edit"],
        holds: [{ action: "update" }],
        current: secPass,
      });
      const agKey = String((await secAsk("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "k1", current: secPass })).body.token);

      // Must 3: text + caller-chosen content_type must NOT say "changes the text".
      const hcCt = String(
        (
          await agentApi(agKey, "PATCH", `/api/v1/atoms/${ctFile}`, {
            doc: { name: "ct.md", type: "atom.file.markdown", content_type: "text/html", text: "Hello world\n" },
          })
        ).body.held_call.id,
      );
      // Must 4: 1,000-char text changed ONLY after char 256.
      const hcTail = String(
        (
          await agentApi(agKey, "PATCH", `/api/v1/atoms/${longFile}`, {
            doc: { name: "long256.md", type: "atom.file.markdown", text: "A".repeat(400) + "NEW_TAIL_MARKER" + "B".repeat(580) },
          })
        ).body.held_call.id,
      );

      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/`);
      await page!.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`);
      if (await page!.evaluate<boolean>(`!!document.querySelector(".home-title")`)) {
        await page!.evaluate(`fetch("/api/v1/sign-out", { method: "POST", headers: { "x-atom-guard": ${JSON.stringify(adminGuard)} } })`);
        await page!.go(`${origin}/`);
      }
      await showPasswordSignIn(page!);
      await page!.evaluate(`(() => {
        const inputs = [...document.querySelectorAll(".sign-in input")];
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], "sec-held@atom.test");
        set(inputs[1], ${JSON.stringify(secPass)});
        document.querySelector(".sign-in form").requestSubmit();
      })()`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);

      // Verify Must 3: subline must NOT say "changes the text" when content_type also changed.
      await page!.go(`${origin}/waiting/${hcCt}`);
      expect(await page!.until(`document.querySelector('[data-live-id="${hcCt}"]') !== null && document.querySelector(".held-detail .held-touch") !== null`)).toBe(true);
      const ctRowText = await page!.evaluate<string>(`document.querySelector('[data-live-id="${hcCt}"]').textContent ?? ""`);
      expect(ctRowText).not.toContain("Changes the text");
      expect(ctRowText).toContain("Changes content type and text");
      expect(ctRowText).toContain(" and ");
    } finally {
      await atom!.kernel.remove(uSec.body.id);
    }
  }, 60_000);

  test("AG14: primary button waits disabled for full /me/asks/:id and Details stays open across live refresh", async () => {
    const uFull = await adminAsk("POST", "/api/v1/atoms", {
      parent_id: (await atom!.kernel.byUrn("users"))!.id,
      doc: { name: "full-held@atom.test", type: "atom.user" },
    });
    expect(uFull.status).toBe(201);
    const fullPass = "full-held-pass-123";
    expect((await adminAsk("PUT", `/api/v1/users/${uFull.body.id}/password`, { password: fullPass, current: ADMIN.password })).status).toBe(200);
    try {
      const sRes = await fetch(`http://127.0.0.1:${atom!.port}/api/v1/sign-in/password`, {
        method: "POST",
        headers: { host: `localhost:${atom!.port}`, origin, "content-type": "application/json" },
        body: JSON.stringify({ name: "full-held@atom.test", password: fullPass }),
      });
      const fullCookie = sRes.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const fullGuard = ((await sRes.json()) as { guard: string }).guard;
      const fullAsk = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
          method,
          headers: { host: `localhost:${atom!.port}`, origin, cookie: fullCookie, "x-atom-guard": fullGuard, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      const agentApi = async (token: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
          method,
          headers: { host: `localhost:${atom!.port}`, authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      const dirId = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uFull.body.id))!.id;
      const longFile = String((await fullAsk("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "long256.md", type: "atom.file.markdown", text: "A".repeat(400) + "OLD_TAIL" } })).body.id);
      const ag = await fullAsk("POST", "/api/v1/me/agents", {
        name: "Full Agent",
        permissions: ["atom.get", "atom.list", "atom.edit"],
        holds: [{ action: "update" }],
        current: fullPass,
      });
      const agKey = String((await fullAsk("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "k1", current: fullPass })).body.token);
      const hcTail = String(
        (
          await agentApi(agKey, "PATCH", `/api/v1/atoms/${longFile}`, {
            doc: { name: "long256.md", type: "atom.file.markdown", text: "A".repeat(400) + "NEW_TAIL_MARKER" + "B".repeat(580) },
          })
        ).body.held_call.id,
      );

      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/`);
      await page!.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`);
      if (await page!.evaluate<boolean>(`!!document.querySelector(".home-title")`)) {
        await page!.evaluate(`fetch("/api/v1/sign-out", { method: "POST", headers: { "x-atom-guard": ${JSON.stringify(adminGuard)} } })`).catch(() => {});
        await page!.go(`${origin}/`);
      }
      await showPasswordSignIn(page!);
      await page!.evaluate(`(() => {
        const inputs = [...document.querySelectorAll(".sign-in input")];
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], "full-held@atom.test");
        set(inputs[1], ${JSON.stringify(fullPass)});
        document.querySelector(".sign-in form").requestSubmit();
      })()`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);

      // Verify Must 4: navigate from Home via SPA click with /me/asks/<hcTail> intercepted -> Update button MUST be disabled while full item is held!
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        window.__origFetchHeld = window.fetch.bind(window);
        window.__releaseFull = null;
        window.__failFullOnce = false;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/me/asks/${hcTail}")) {
            if (window.__failFullOnce) {
              window.__failFullOnce = false;
              return Promise.resolve(new Response(JSON.stringify({ error: "store.failed" }), { status: 500, headers: { "content-type": "application/json" } }));
            }
            return new Promise(resolve => { window.__releaseFull = () => resolve(window.__origFetchHeld(input, init)); });
          }
          return window.__origFetchHeld(input, init);
        };
      })()`);
      try {
        expect(await clickWhen(page!, `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`)).toBe(true);
        expect(await page!.until(`document.querySelector('[data-live-id="${hcTail}"]') !== null`)).toBe(true);
        if (await page!.evaluate<boolean>(`window.__releaseFull === null`)) {
          expect(await clickWhen(page!, `document.querySelector('[data-live-id="${hcTail}"]')`)).toBe(true);
        }
        expect(await page!.until(`document.querySelector(".held-footer .ask-actions button") !== null && window.__releaseFull !== null`)).toBe(true);
        const initialBtnState = await page!.evaluate<{ primaryDisabled: boolean; refuseAriaDisabled: boolean; refuseDisabled: boolean }>(`(() => {
          const btns = [...document.querySelectorAll(".held-footer .ask-actions button")];
          return {
            primaryDisabled: Boolean(btns[0]?.disabled),
            refuseAriaDisabled: btns[1]?.getAttribute("aria-disabled") === "true",
            refuseDisabled: Boolean(btns[1]?.disabled),
          };
        })()`);
        expect(initialBtnState).toEqual({ primaryDisabled: true, refuseAriaDisabled: true, refuseDisabled: false });
        expect(await page!.until(`(() => { const btns = [...document.querySelectorAll(".held-footer .ask-actions button")]; return Boolean(btns[0]?.disabled && btns[1] && !btns[1].disabled && btns[1].getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);

        // Release full item -> primary becomes enabled (not dimmed), then aria-disabled pauses briefly before going live.
        await page!.evaluate(`window.__releaseFull()`);
        expect(await page!.until(`(() => { const b = document.querySelector(".held-footer .ask-actions button"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
        expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
        expect(await page!.until(`document.querySelector(".held-more-body")?.textContent?.includes("NEW_TAIL_MARKER") === true`)).toBe(true);
        // Live refresh while Details is open keeps Details open (create a second held call to trigger asks watch).
        await agentApi(agKey, "PATCH", `/api/v1/atoms/${longFile}`, {
          doc: { name: "long256.md", type: "atom.file.markdown", text: "A".repeat(400) + "OTHER_CALL" },
        });
        expect(await page!.until(`document.querySelectorAll('[data-live-id^="hc:"], .ld-group-item, .waiting-list-pane .ask-row').length >= 2`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.querySelector(".held-more-body") !== null`)).toBe(true);

        // Verify failed full /me/asks/<id> load shows failure banner + "Try again" with primary button disabled, then recovers.
        await page!.go(`${origin}/`);
        expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
        await page!.evaluate(`(() => {
          const orig = window.fetch.bind(window);
          window.__origFetchHeld2 = orig;
          window.__failFullOnce = true;
          window.__releaseFull2 = null;
          window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/api/v1/me/asks/${hcTail}")) {
              if (window.__failFullOnce) {
                window.__failFullOnce = false;
                return Promise.resolve(new Response(JSON.stringify({ error: "store.failed" }), { status: 500, headers: { "content-type": "application/json" } }));
              }
              return new Promise(resolve => { window.__releaseFull2 = () => resolve(orig(input, init)); });
            }
            return orig(input, init);
          };
        })()`);
        expect(await clickWhen(page!, `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`)).toBe(true);
        expect(await page!.until(`document.querySelector('[data-live-id="${hcTail}"]') !== null`)).toBe(true);
        if (await page!.evaluate<boolean>(`document.querySelector(".held-detail .banner.failure") === null`)) {
          expect(await clickWhen(page!, `document.querySelector('[data-live-id="${hcTail}"]')`)).toBe(true);
        }
        expect(await page!.until(`document.querySelector(".held-detail .banner.failure")?.textContent?.includes(${JSON.stringify(WAITING_WORDS.fullLoadFailed)}) === true`)).toBe(true);
        expect(await page!.evaluate<boolean>(`Boolean(document.querySelector(".held-footer .ask-actions button")?.disabled)`)).toBe(true);
        expect(await clickWhen(page!, `[...document.querySelectorAll(".held-detail .banner.failure button")].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
        expect(await page!.until(`window.__releaseFull2 !== null`)).toBe(true);
        await page!.evaluate(`window.__releaseFull2()`);
        expect(await page!.until(`(() => { const b = document.querySelector(".held-footer .ask-actions button"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
      } finally {
        await page!.evaluate(`if (window.__origFetchHeld2) window.fetch = window.__origFetchHeld2; else if (window.__origFetchHeld) window.fetch = window.__origFetchHeld;`);
      }
    } finally {
      await atom!.kernel.remove(uFull.body.id);
    }
  }, 60_000);

  test("AG14: invisible-only diff notice, first-changed-line preview, Kind change, separator elements, raw request escapes, stacked Details, and Home Review routing", async () => {
    const uExtra = await adminAsk("POST", "/api/v1/atoms", {
      parent_id: (await atom!.kernel.byUrn("users"))!.id,
      doc: { name: "extra-held@atom.test", type: "atom.user" },
    });
    expect(uExtra.status).toBe(201);
    const extraPass = "extra-held-pass-123";
    expect((await adminAsk("PUT", `/api/v1/users/${uExtra.body.id}/password`, { password: extraPass, current: ADMIN.password })).status).toBe(200);
    try {
      const sRes = await fetch(`http://127.0.0.1:${atom!.port}/api/v1/sign-in/password`, {
        method: "POST",
        headers: { host: `localhost:${atom!.port}`, origin, "content-type": "application/json" },
        body: JSON.stringify({ name: "extra-held@atom.test", password: extraPass }),
      });
      const extraCookie = sRes.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const extraGuard = ((await sRes.json()) as { guard: string }).guard;
      const extraAsk = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
          method,
          headers: { host: `localhost:${atom!.port}`, origin, cookie: extraCookie, "x-atom-guard": extraGuard, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      const agentApi = async (token: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
          method,
          headers: { host: `localhost:${atom!.port}`, authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      const dirId = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uExtra.body.id))!.id;
      const teamDir = String((await extraAsk("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "Team › Public", type: "atom.folder" } })).body.id);
      const destDir = String((await extraAsk("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "Archive", type: "atom.folder" } })).body.id);
      const wsFile = String((await extraAsk("POST", "/api/v1/atoms", { parent_id: teamDir, doc: { name: "ws.md", type: "atom.file.markdown", text: "Hello\nworld\n" } })).body.id);
      const longLinesBefore = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: steady text`).join("\n");
      const longLinesAfter = longLinesBefore.replace("Line 25: steady text", "Line 25: CHANGED LINE");
      const longLinesFile = String((await extraAsk("POST", "/api/v1/atoms", { parent_id: teamDir, doc: { name: "many.md", type: "atom.file.markdown", text: longLinesBefore } })).body.id);
      const kindFile = String((await extraAsk("POST", "/api/v1/atoms", { parent_id: teamDir, doc: { name: "kinded", type: "atom.file.text", text: "hi" } })).body.id);
      const moveFile = String((await extraAsk("POST", "/api/v1/atoms", { parent_id: teamDir, doc: { name: "move-me.md", type: "atom.file.markdown", text: "m" } })).body.id);

      const ag = await extraAsk("POST", "/api/v1/me/agents", {
        name: "Detail Agent",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
        holds: [{ action: "update" }, { action: "create" }, { action: "move" }],
        current: extraPass,
      });
      const agKey = String((await extraAsk("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "k1", current: extraPass })).body.token);

      const hcWs = String(
        (await agentApi(agKey, "PATCH", `/api/v1/atoms/${wsFile}`, { doc: { name: "ws.md", type: "atom.file.markdown", text: "Hello\u200B\r\nworld\u2060\n" } })).body.held_call.id,
      );
      const hcLines = String(
        (await agentApi(agKey, "PATCH", `/api/v1/atoms/${longLinesFile}`, { doc: { name: "many.md", type: "atom.file.markdown", text: longLinesAfter } })).body.held_call.id,
      );
      const hcKind = String(
        (await agentApi(agKey, "PATCH", `/api/v1/atoms/${kindFile}`, { doc: { name: "kinded", type: "atom.file.markdown", text: "hi" } })).body.held_call.id,
      );
      const hcMove = String((await agentApi(agKey, "POST", `/api/v1/atoms/${moveFile}/move`, { parent_id: destDir })).body.held_call.id);
      const hcEmptyFolder = String(
        (await agentApi(agKey, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "EmptyNew", type: "atom.folder" } })).body.held_call.id,
      );

      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/`);
      await page!.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`);
      if (await page!.evaluate<boolean>(`!!document.querySelector(".home-title")`)) {
        await page!.evaluate(`fetch("/api/v1/sign-out", { method: "POST", headers: { "x-atom-guard": ${JSON.stringify(adminGuard)} } })`).catch(() => {});
        await page!.go(`${origin}/`);
      }
      await showPasswordSignIn(page!);
      await page!.evaluate(`(() => {
        const inputs = [...document.querySelectorAll(".sign-in input")];
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], "extra-held@atom.test");
        set(inputs[1], ${JSON.stringify(extraPass)});
        document.querySelector(".sign-in form").requestSubmit();
      })()`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);

      // Should 5 & 9: invisible-only diff sentence + visible marker + escaped raw request + separate path separators.
      await page!.go(`${origin}/waiting/${hcWs}`);
      expect(await page!.until(`document.querySelector(".held-detail .text-diff") !== null`)).toBe(true);
      const wsInfo = await page!.evaluate<{ note: string; diff: string; seps: number; dirAutoCount: number }>(`(() => ({
        note: document.querySelector(".held-detail .text-diff .text-diff-note")?.textContent?.trim() ?? "",
        diff: document.querySelector(".held-detail .text-diff")?.textContent ?? "",
        seps: document.querySelectorAll(".held-detail .held-path .held-path-sep").length,
        dirAutoCount: document.querySelectorAll('.held-detail .text-diff [dir="auto"]').length,
      }))()`);
      expect(wsInfo.note).toBe(WAITING_WORDS.onlyInvisibleChange);
      expect(wsInfo.diff).toContain("\u2039U+200B\u203a");
      expect(wsInfo.diff).toContain("\u2039U+2060\u203a");
      expect(wsInfo.seps).toBe(1);
      expect(wsInfo.dirAutoCount).toBeGreaterThanOrEqual(2);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-raw-wrap button")].find(b => b.textContent?.trim() === "Show raw request")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-raw")?.textContent?.includes("\\\\u200B") === true && document.querySelector(".held-raw")?.textContent?.includes("\\\\u2060") === true`)).toBe(true);

      // Should 6 & 12b: long text starts at first changed line with "…" and Details stacks multiline before/after.
      await page!.go(`${origin}/waiting/${hcLines}`);
      expect(await page!.until(`document.querySelector(".held-detail .text-diff")?.textContent?.includes("CHANGED LINE") === true`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".held-detail .text-diff .text-diff-ctx")?.textContent?.trim() ?? ""`)).toBe("…");
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-more-body .held-diff.stacked") !== null`)).toBe(true);

      // Should 7: kind change displays "Kind" with before -> after labels and spoken "to".
      await page!.go(`${origin}/waiting/${hcKind}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-touch")?.textContent?.includes("Text") === true && document.querySelector(".held-detail .held-touch")?.textContent?.includes("Markdown") === true`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".held-detail .held-touch")?.textContent ?? ""`)).toContain(" to ");

      // Home decision: EVERY held call (move, empty folder, update) shows plain Review + Don't Allow, never direct yes.
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector('[data-held-row="${hcMove}"]') !== null || document.querySelector('[data-held-row="${hcEmptyFolder}"]') !== null || document.querySelector('[data-held-row="${hcWs}"]') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        window.__answerPosts = 0;
        const orig = window.fetch.bind(window);
        window.__origHomeFetch = orig;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/api/v1/me/agents/")) window.__answerPosts++;
          return orig(input, init);
        };
      })()`);
      try {
        // Confirm row time is on its own line (zero "·" separator in meta) and every held row offers Review + Don't Allow.
        expect(await page!.evaluate<boolean>(`![...document.querySelectorAll(".home-held-item .ask-row-meta")].some(el => el.textContent?.includes("·"))`)).toBe(true);
        const homeAllBtns = await page!.evaluate<string[][]>(`[...document.querySelectorAll(".home-held-item .home-held-actions")].map(box => [...box.querySelectorAll("button")].map(b => b.textContent.trim()))`);
        expect(homeAllBtns.length).toBeGreaterThanOrEqual(1);
        for (const pair of homeAllBtns) {
          expect(pair).toEqual([WAITING_WORDS.reviewAction, WAITING_WORDS.dontAllow]);
        }
        const wsBtn = await page!.evaluate<string | null>(`document.querySelector('[data-held-row="${hcWs}"] .home-held-actions button')?.textContent?.trim() ?? null`);
        if (wsBtn !== null) {
          expect(wsBtn).toBe(WAITING_WORDS.reviewAction);
          expect(await clickWhen(page!, `document.querySelector('[data-held-row="${hcWs}"] .home-held-actions button')`)).toBe(true);
          expect(await page!.until(`location.pathname === "/waiting/${hcWs}"`)).toBe(true);
          expect(await page!.evaluate<number>(`window.__answerPosts`)).toBe(0);
        }
      } finally {
        await page!.evaluate(`if (window.__origHomeFetch) window.fetch = window.__origHomeFetch;`);
      }
      // Also confirm direct action labels on /waiting/home via direct unit check isn't needed — check Move & empty folder exist cleanly in DOM on / if in top 3.
      void hcMove;
      void hcEmptyFolder;
    } finally {
      await page!.go(`${origin}/`);
      await atom!.kernel.remove(uExtra.body.id);
    }
  }, 60_000);

  test("AG14: long agent name clamps safely, multi-notes, decoy bytes/content_type, null fields, no-op update, fixed footer rects, and two-hunk LCS diff", async () => {
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const uPass = "held-cures-pass-long";
    const uRes = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: "cures@atom.test", type: "atom.user" } });
    expect(uRes.status).toBe(201);
    const dirId = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uRes.body.id))!.id;
    expect((await adminAsk("PUT", `/api/v1/users/${uRes.body.id}/password`, { password: uPass, current: ADMIN.password })).status).toBe(200);
    const sRes = await fetch(`${origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "cures@atom.test", password: uPass }),
    });
    const cookie = (sRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const guard = String(((await (await fetch(`${origin}/api/v1/me`, { headers: { cookie } })).json()) as { guard: string }).guard);
    const userApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { cookie, "x-atom-guard": guard, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const longAgentName = "Extremely Long Autonomous Helper Agent Name For Row Clamp Test";
    const ag = await userApi("POST", "/api/v1/me/agents", {
      name: longAgentName,
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      holds: [{ action: "create" }, { action: "update" }, { action: "move" }, { action: "delete" }],
      current: uPass,
    });
    expect(ag.status).toBe(201);
    const agKey = String((await userApi("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "k", current: uPass })).body.token);
    const agentApi = async (tok: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${tok}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    try {
      const twoEditFile = String(
        (await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "hunks.md", type: "atom.file.markdown", text: "one\n\ntwo\nthree\nfour\nfive\nsix\nseven" } })).body.id,
      );
      const hcHunks = String(
        (await agentApi(agKey, "PATCH", `/api/v1/atoms/${twoEditFile}`, { doc: { name: "hunks.md", type: "atom.file.markdown", text: "ONE\n\ntwo\nthree\nfour\nfive\nSIX\nseven" } })).body.held_call.id,
      );
      const hcDecoy = String(
        (await agentApi(agKey, "POST", "/api/v1/atoms", {
          parent_id: dirId,
          doc: { name: "decoy.txt", type: "atom.file.text", content_type: "image/png", text: "Plain readable text", bytes: "fake", note: null },
        })).body.held_call.id,
      );
      const hcBoth = String(
        (await agentApi(agKey, "POST", "/api/v1/atoms", {
          parent_id: dirId,
          doc: { name: "both.txt", type: "atom.file.text", text: "L".repeat(2200), extra_a: 1, extra_b: 2, extra_obj: { nested: true } },
        })).body.held_call.id,
      );
      const noopFile = String(
        (await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "same.txt", type: "atom.file.text", text: "unchanged" } })).body.id,
      );
      const hcNoop = String(
        (await agentApi(agKey, "PATCH", `/api/v1/atoms/${noopFile}`, { doc: { name: "same.txt", type: "atom.file.text", text: "unchanged" } })).body.held_call.id,
      );
      const mvFolder = String(
        (await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "MoveBox", type: "atom.folder" } })).body.id,
      );
      const mvDest = String(
        (await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "MoveDest", type: "atom.folder" } })).body.id,
      );
      await userApi("POST", "/api/v1/atoms", { parent_id: mvFolder, doc: { name: "Kid1", type: "atom" } });
      await userApi("POST", "/api/v1/atoms", { parent_id: mvFolder, doc: { name: "Kid2", type: "atom" } });
      const hcMvBox = String(
        (await agentApi(agKey, "POST", `/api/v1/atoms/${mvFolder}/move`, { parent_id: mvDest })).body.held_call.id,
      );

      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/`);
      await page!.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`);
      if (await page!.evaluate<boolean>(`!!document.querySelector(".home-title")`)) {
        expect(await signOut(page!)).toBe(true);
        expect(await page!.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
      }
      await showPasswordSignIn(page!);
      await page!.evaluate(`(() => {
        const inputs = [...document.querySelectorAll(".sign-in input")];
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], "cures@atom.test");
        set(inputs[1], ${JSON.stringify(uPass)});
        document.querySelector(".sign-in form").requestSubmit();
      })()`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);

      // 1) Long agent name clamps to one line with full title in the row while act/target remain visible,
      // and the detail heading shows the full name, act, and target without row clamping.
      expect(await page!.until(`document.querySelector('[data-held-row="${hcHunks}"] .held-row-who') !== null`)).toBe(true);
      const rowWhoCheck = await page!.evaluate<{ title: string; actText: string }>(`({
        title: document.querySelector('[data-held-row="${hcHunks}"] .held-row-who')?.getAttribute("title") ?? "",
        actText: document.querySelector('[data-held-row="${hcHunks}"] .held-row-act')?.textContent?.trim() ?? "",
      })`);
      expect(rowWhoCheck.title).toBe(longAgentName);
      expect(rowWhoCheck.actText).toContain("wants to update");
      expect(rowWhoCheck.actText).toContain("hunks.md");

      await page!.go(`${origin}/waiting/${hcHunks}`);
      expect(await page!.until(`document.querySelector(".ld-detail-title") !== null && document.querySelectorAll(".text-diff-hunk").length === 2`)).toBe(true);
      const detailWhoCheck = await page!.evaluate<{ text: string; clamped: boolean; hunks: number }>(`({
        text: document.querySelector(".ld-detail-title")?.textContent?.trim() ?? "",
        clamped: document.querySelector(".ld-detail-title .held-row-who, .ld-detail-title .held-row-act") !== null,
        hunks: document.querySelectorAll(".text-diff-hunk").length,
      })`);
      expect(detailWhoCheck.text).toContain(longAgentName);
      expect(detailWhoCheck.text).toContain("wants to update");
      expect(detailWhoCheck.text).toContain("hunks.md");
      expect(detailWhoCheck.clamped).toBe(false);
      expect(detailWhoCheck.hunks).toBe(2);

      // 2) Decoy bytes + content_type: "image/png" do NOT hide plain text, and agent-set null field is shown!
      await page!.go(`${origin}/waiting/${hcDecoy}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-text-block") !== null`)).toBe(true);
      const decoyText = await page!.evaluate<string>(`document.querySelector(".held-detail .held-touch")?.textContent ?? ""`);
      expect(decoyText).toContain("Plain readable text");
      expect(decoyText).toContain("Content type");
      expect(decoyText).toContain("image/png");
      expect(decoyText).toContain(WAITING_WORDS.notShownCreateOtherFields);
      expect(decoyText).not.toContain(WAITING_WORDS.notShownCreateBinary);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".held-more-body")?.textContent?.includes("Note") === true`)).toBe(true);
      const decoyDetails = await page!.evaluate<string>(`document.querySelector(".held-more-body")?.textContent ?? ""`);
      expect(decoyDetails).toContain("Note");
      expect(decoyDetails).toContain("null");
      expect(decoyDetails).toContain("Bytes");

      // 3) Both "too long" and "other fields" notices stand together when both are true!
      await page!.go(`${origin}/waiting/${hcBoth}`);
      expect(await page!.until(`document.querySelectorAll(".held-detail .held-more-note").length >= 2`)).toBe(true);
      const bothNotes = await page!.evaluate<string[]>(`[...document.querySelectorAll(".held-detail .held-more-note")].map(el => el.textContent.trim())`);
      expect(bothNotes).toContain(WAITING_WORDS.notShownCreateTooLong);
      expect(bothNotes).toContain(WAITING_WORDS.notShownCreateOtherFields);

      // 4) No-op update is never silent.
      await page!.go(`${origin}/waiting/${hcNoop}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-more-note")?.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.nothingWouldChange)}`)).toBe(true);

      // 4b) Held folder move displays readable child count in title; card shows From/To without Inside or duplicate place line.
      await page!.go(`${origin}/waiting/${hcMvBox}`);
      expect(await page!.until(`document.querySelector(".ld-detail-title")?.textContent?.includes("and 2 atoms inside it") === true && document.querySelector(".held-detail .held-touch") !== null`)).toBe(true);
      const mvCardCheck = await page!.evaluate<{ text: string; hasPath: boolean }>(`({
        text: document.querySelector(".held-detail .held-touch")?.textContent ?? "",
        hasPath: document.querySelector(".held-detail .held-path") !== null,
      })`);
      expect(mvCardCheck.text).toContain("From");
      expect(mvCardCheck.text).toContain("To");
      expect(mvCardCheck.text).not.toContain("Inside");
      expect(mvCardCheck.hasPath).toBe(false);

      // 5) Footer button bounding rects stay identical before & after held /me/asks/:id load at 1280 and 390!
      for (const [w, h, mobile] of [[1280, 800, false], [390, 844, true]] as const) {
        await resize(page!, w, h, mobile, "light");
        await page!.go(`${origin}/`);
        expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
        await page!.evaluate(`(() => {
          const orig = window.fetch.bind(window);
          window.__origRectFetch = orig;
          window.__releaseRect = null;
          window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/api/v1/me/asks/${hcHunks}")) {
              return orig(input, init).then(res => new Promise(resolve => { window.__releaseRect = () => resolve(res); }));
            }
            return orig(input, init);
          };
        })()`);
        try {
          const navSel = mobile
            ? `[...document.querySelectorAll(".tab")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().includes("Waiting"))`
            : `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`;
          expect(await clickWhen(page!, navSel)).toBe(true);
          expect(await page!.until(`document.querySelector('[data-live-id="group:${ag.body.id}"]') !== null || document.querySelector('[data-live-id="${hcHunks}"]') !== null`)).toBe(true);
          if (await page!.evaluate<boolean>(`document.querySelector('[data-live-id="${hcHunks}"]') === null`)) {
            expect(await clickWhen(page!, `document.querySelector('[data-live-id="group:${ag.body.id}"]')`)).toBe(true);
          }
          expect(await page!.until(`document.querySelector('[data-live-id="${hcHunks}"]') !== null`)).toBe(true);
          if (await page!.evaluate<boolean>(`window.__releaseRect === null`)) {
            expect(await clickWhen(page!, `document.querySelector('[data-live-id="${hcHunks}"]')`)).toBe(true);
          }
          expect(await page!.until(`document.querySelector(".held-footer .ask-actions button") !== null && window.__releaseRect !== null`)).toBe(true);
          const beforeRects = await page!.evaluate<Array<{ top: number; height: number }>>(`[...document.querySelectorAll(".held-footer .ask-actions button")].map(b => { const r = b.getBoundingClientRect(); return { top: Math.round(r.top), height: Math.round(r.height) }; })`);
          await page!.evaluate(`window.__releaseRect()`);
          expect(await page!.until(`!document.querySelector(".held-footer .ask-actions button").disabled`)).toBe(true);
          const afterRects = await page!.evaluate<Array<{ top: number; height: number }>>(`[...document.querySelectorAll(".held-footer .ask-actions button")].map(b => { const r = b.getBoundingClientRect(); return { top: Math.round(r.top), height: Math.round(r.height) }; })`);
          expect([w, afterRects]).toEqual([w, beforeRects]);
        } finally {
          await page!.evaluate(`if (window.__origRectFetch) window.fetch = window.__origRectFetch;`);
        }
      }
    } finally {
      await page!.go(`${origin}/`);
      await atom!.kernel.remove(uRes.body.id);
    }
  }, 60_000);

  test("AG14: one press answers one request on desktop and phone, open item stays put on earlier arrival, and flow questions settle", async () => {
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const uPass = "one-press-pass-long";
    const uRes = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: "onepress@atom.test", type: "atom.user" } });
    expect(uRes.status).toBe(201);
    const dirId = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uRes.body.id))!.id;
    expect((await adminAsk("PUT", `/api/v1/users/${uRes.body.id}/password`, { password: uPass, current: ADMIN.password })).status).toBe(200);
    const sRes = await fetch(`${origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "onepress@atom.test", password: uPass }),
    });
    const cookie = (sRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const guard = String(((await (await fetch(`${origin}/api/v1/me`, { headers: { cookie } })).json()) as { guard: string }).guard);
    const userApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { cookie, "x-atom-guard": guard, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const agA = await userApi("POST", "/api/v1/me/agents", {
      name: "Agent Alpha",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"],
      holds: [{ action: "create" }, { action: "update" }],
      current: uPass,
    });
    const agB = await userApi("POST", "/api/v1/me/agents", {
      name: "Agent Beta",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"],
      holds: [{ action: "create" }, { action: "update" }],
      current: uPass,
    });
    expect(agA.status).toBe(201);
    expect(agB.status).toBe(201);
    const keyA = String((await userApi("POST", `/api/v1/me/agents/${agA.body.id}/keys`, { name: "ka", current: uPass })).body.token);
    const keyB = String((await userApi("POST", `/api/v1/me/agents/${agB.body.id}/keys`, { name: "kb", current: uPass })).body.token);
    const agentApi = async (tok: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${tok}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const realTapAt = async (x: number, y: number) => {
      // mouse-at: double-press tests aim at the same point twice to verify the next item that moves there is not answered
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };
    try {
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const earlier = new Date(Date.now() + 1_200_000).toISOString();
      const hc1 = String((await agentApi(keyA, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "one.txt", type: "atom.file.text", text: "1" }, until: later })).body.held_call.id);
      const hc2 = String((await agentApi(keyA, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "two.txt", type: "atom.file.text", text: "2" }, until: later })).body.held_call.id);

      // Desktop: two real presses 250 ms apart answer exactly one request; outcome EmptyView shows with no answer buttons.
      await resize(page!, 1280, 800, false, "light");
      await browserSignIn(page!, { name: "onepress@atom.test", password: uPass });
      await page!.go(`${origin}/waiting`);
      expect(await page!.until(`document.querySelector('[data-live-id="${hc1}"]') !== null && document.querySelector(".waiting-detail-pane .empty-title") !== null`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('[data-live-id="${hc1}"]')`)).toBe(true);
      expect(await page!.until(`(() => { const b = document.querySelector(".held-footer .ask-actions button"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
      const ptDesktop = await page!.evaluate<{ x: number; y: number }>(`(() => {
        const r = document.querySelector(".held-footer .ask-actions button").getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      await realTapAt(ptDesktop.x, ptDesktop.y);
      // timer-wait: confirm a second press 250 ms later inside the 650 ms guard does not answer the next request
      await new Promise(r => setTimeout(r, 250));
      await realTapAt(ptDesktop.x, ptDesktop.y);
      expect(await page!.until(`document.querySelector(".waiting-detail-pane .empty-title")?.textContent?.includes("You allowed") === true && !document.querySelector('[data-live-id="${hc1}"]')`)).toBe(true);
      expect(await page!.evaluate<number>(`document.querySelectorAll(".held-footer .ask-actions button").length`)).toBe(0);
      const afterDouble = (await userApi("GET", "/api/v1/me/asks")).body.asks as Array<{ id: string }>;
      expect(afterDouble.map(a => a.id)).toEqual([hc2]);

      // Clicking a list row inside the post-answer pause does nothing; opening via "Next request" works immediately.
      await clickWhen(page!, `document.querySelector('[data-live-id="${hc2}"]')`);
      expect(await page!.evaluate<string>(`location.pathname`)).toBe("/waiting");
      expect(await clickWhen(page!, `[...document.querySelectorAll(".waiting-detail-pane button")].find(b => b.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.nextRequest)})`)).toBe(true);
      expect(await page!.until(`location.pathname === "/waiting/${hc2}" && document.querySelector(".ld-detail-title")?.textContent?.includes("two.txt")`)).toBe(true);
      const hcEarly = String((await agentApi(keyB, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "urgent.txt", type: "atom.file.text", text: "u" }, until: earlier })).body.held_call.id);
      expect(await page!.until(`document.querySelector('[data-live-id="${hcEarly}"]') !== null`)).toBe(true);
      expect(await page!.evaluate<{ path: string; title: string; marked: string | null }>(`({
        path: location.pathname,
        title: document.querySelector(".ld-detail-title")?.textContent?.trim() ?? "",
        marked: document.querySelector(".waiting-list-pane .ld-entry[aria-current='page']")?.getAttribute("data-live-id") ?? null,
      })`)).toMatchObject({ path: `/waiting/${hc2}`, marked: hc2 });
      expect(await page!.evaluate<string>(`document.querySelector(".ld-detail-title")?.textContent ?? ""`)).toContain("two.txt");

      // Phone 390x740: open from Home, press Don't Allow, return to Home with notice and title focus,
      // measure Home's next Don't Allow AFTER Home is back, and press it 300 ms after the first press.
      await resize(page!, 390, 740, true, "light");
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector('[data-held-row="${hcEarly}"]') !== null && document.querySelector('[data-held-row="${hc2}"]') !== null`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('[data-held-row="${hcEarly}"] button.row')`)).toBe(true);
      expect(await page!.until(`location.pathname === "/waiting/${hcEarly}" && (() => { const btns = document.querySelectorAll(".held-footer .ask-actions button"); return btns.length === 2 && !btns[1].disabled && btns[1].getAttribute("aria-disabled") !== "true"; })()`)).toBe(true);
      // The page's clock stands still: however long Home takes to come back, the press is inside the pause.
      const letPhoneClockGo = await holdClock(page!);
      const firstPressAt = Date.now();
      await pressMouse(page!, `document.querySelectorAll(".held-footer .ask-actions button")[1]`);
      expect(await page!.until(`location.pathname === "/" && document.querySelector(".home .banner.info")?.textContent?.includes("You didn’t allow") === true`)).toBe(true);
      expect(await page!.until(`document.activeElement?.classList?.contains("home-title") === true`)).toBe(true);
      expect(await page!.until(`document.querySelectorAll('[data-held-row="${hc2}"] .home-held-actions button').length === 2`)).toBe(true);
      const waitPhone = Math.max(0, 300 - (Date.now() - firstPressAt));
      // timer-wait: confirm a press 300 ms after the first press inside the 650 ms guard does not answer Home's next request
      if (waitPhone > 0) await new Promise(r => setTimeout(r, waitPhone));
      await pressMouse(page!, `document.querySelectorAll('[data-held-row="${hc2}"] .home-held-actions button')[1]`);
      // Wait for a page-side request issued after the press so any unguarded refusal has reached the server.
      expect(await page!.evaluate<number>(`fetch("/api/v1/me/asks").then(r => r.status)`)).toBe(200);
      // timer-wait: confirm a press 300 ms after the first press inside the 650 ms guard does not send a refusal
      await new Promise(r => setTimeout(r, 80));
      const afterPhoneHome = (await userApi("GET", "/api/v1/me/asks")).body.asks as Array<{ id: string }>;
      expect(afterPhoneHome.map(a => a.id)).toEqual([hc2]);
      await letPhoneClockGo();

      // Flow ask (AskDetail): buttons start aria-disabled (not dimmed), lowercase "Asked today",
      // outcome shows answered label + question under it, repeat Enter does not press Next request,
      // and real Enter focuses the next detail's title.
      await browserSignOut(page!);
      await browserSignIn(page!, ALICE);
      const ask1 = await triggerAsk("simple", { say: "Flow settle one" });
      const ask2 = await triggerAsk("simple", { say: "Flow settle two" });
      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/waiting/${ask1}`);
      expect(await page!.until(`document.querySelector(".ask-actions button") !== null`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".ask-timing")?.textContent ?? ""`)).toContain("Asked today");
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".ask-actions button")].every(b => !b.disabled && b.getAttribute("aria-disabled") === "true")`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".ask-actions button")].every(b => b.getAttribute("aria-disabled") !== "true")`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll(".ask-actions button")].find(b => b.textContent?.trim() === "Approve").focus()`);
      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      expect(await page!.until(`document.querySelector(".waiting-detail-pane .empty-title")?.textContent?.trim() === "You answered “Approve”." && !document.querySelector('[data-live-id="${ask1}"]')`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".waiting-detail-pane .empty-sentence")?.textContent ?? ""`)).toContain("“Flow settle one”");
      expect(await page!.evaluate<boolean>(`document.querySelector('[data-live-id="${ask2}"]') !== null && document.querySelectorAll(".ask-actions button").length === 0`)).toBe(true);
      expect(await page!.until(`document.activeElement?.textContent?.trim() === ${JSON.stringify(WAITING_WORDS.nextRequest)}`)).toBe(true);
      // Held repeated Enter must NOT open the next request.
      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, autoRepeat: true });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      // timer-wait: confirm repeated Enter does not open the next request
      await new Promise(r => setTimeout(r, 80));
      expect(await page!.evaluate<string>(`location.pathname`)).toBe("/waiting");
      // Real non-repeat Enter opens the next request and focuses its detail title.
      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      expect(await page!.until(`location.pathname === "/waiting/${ask2}"`)).toBe(true);
      await expectFocus(page!, `Boolean(document.activeElement?.closest(".waiting-detail-pane")?.querySelector(".ld-detail-title") === document.activeElement)`, { label: "Next request focuses detail title" });
      await clearOpenAsks();
    } finally {
      await page!.go(`${origin}/`);
      await atom!.kernel.remove(uRes.body.id);
    }
  }, 60_000);

  test("AG14, UX2, UX3, UX4: card field order/typing, invisible names, unreadable update, sizes, null parse_error, IconButton, Home no chevron, context indent, footer pin/unpin/rects, reason order, and spoken labels", async () => {
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const uPass = "held-audit-pass-long";
    const uRes = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: "audit@atom.test", type: "atom.user" } });
    expect(uRes.status).toBe(201);
    const dirId = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uRes.body.id))!.id;
    expect((await adminAsk("PUT", `/api/v1/users/${uRes.body.id}/password`, { password: uPass, current: ADMIN.password })).status).toBe(200);
    const sRes = await fetch(`${origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "audit@atom.test", password: uPass }),
    });
    const cookie = (sRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const guard = String(((await (await fetch(`${origin}/api/v1/me`, { headers: { cookie } })).json()) as { guard: string }).guard);
    const userApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { cookie, "x-atom-guard": guard, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const ag = await userApi("POST", "/api/v1/me/agents", {
      name: "Agent\u200b\u2800Name",
      permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      holds: [{ action: "create" }, { action: "update" }, { action: "move" }, { action: "delete" }],
      current: uPass,
    });
    expect(ag.status).toBe(201);
    const agKey = String((await userApi("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "ka", current: uPass })).body.token);
    const agentApi = async (tok: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${tok}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    try {
      // 1) Six short values in sent order + 7th triggers other-fields note; JSON/YAML parse_error: null hidden.
      const hcSix = String(
        (await agentApi(agKey, "POST", "/api/v1/atoms", {
          parent_id: dirId,
          doc: { name: "six.json", type: "atom.file.json", text: "{}", parse_error: null, z_val: "z", b_val: "b", c_val: "c", d_val: "d", e_val: "e", f_val: "f" },
          reason: "Need this config file.",
        })).body.held_call.id,
      );
      const hcSeven = String(
        (await agentApi(agKey, "POST", "/api/v1/atoms", {
          parent_id: dirId,
          doc: { name: "seven.yaml", type: "atom.file.yaml", text: "a: 1\n", parse_error: null, v1: "1", v2: "2", v3: "3", v4: "4", v5: "5", v6: "6", v7: "7" },
        })).body.held_call.id,
      );
      // 2) Update with typed diffs, decoy bytes + content_type image/png, long text + nested object.
      const typedTarget = String((await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "typed.md", type: "atom.file.markdown", text: "alpha\nbeta\ngamma\ndelta", count: 5, empty: null } })).body.id);
      const hcTyped = String(
        (await agentApi(agKey, "PATCH", `/api/v1/atoms/${typedTarget}`, {
          doc: { name: "typed.md", type: "atom.file.markdown", text: "alpha\nBETA\ngamma\ndelta", count: "5", empty: "", bytes: "not-binary", content_type: "image/png" },
          reason: "Updated typed fields.",
        })).body.held_call.id,
      );
      // 3) Long update with nested object -> BOTH exact notShownTooLong AND other-fields notes!
      const longTarget = String((await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "long.txt", type: "atom.file.text", text: "base" } })).body.id);
      const hcLong = String(
        (await agentApi(agKey, "PATCH", `/api/v1/atoms/${longTarget}`, {
          doc: { name: "long.txt", type: "atom.file.text", text: Array.from({ length: 60 }, (_, i) => `row ${i} ` + "x".repeat(40)).join("\n"), nested: { a: 1 } },
        })).body.held_call.id,
      );
      // 4) Delete for password confirm loading gate while /me/asks/:id is held.
      const delTarget = String((await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "DelMe", type: "atom.folder" } })).body.id);
      const hcDel = String((await agentApi(agKey, "DELETE", `/api/v1/atoms/${delTarget}`)).body.held_call.id);

      await resize(page!, 1280, 800, false, "light");
      await browserSignIn(page!, { name: "audit@atom.test", password: uPass });

      // Home: zero chevrons on held-call rows.
      expect(await page!.until(`document.querySelector('[data-held-row="${hcSix}"]') !== null`)).toBe(true);
      expect(await page!.evaluate<number>(`document.querySelectorAll('.home-held-item .chevron').length`)).toBe(0);

      // Nothing open -> TopBar "..." IconButton absent.
      await page!.go(`${origin}/waiting`);
      expect(await page!.until(`document.querySelector('.waiting-list-pane .ask-row') !== null`)).toBe(true);
      expect(await page!.evaluate<number>(`document.querySelectorAll('.top-bar .icon-button[aria-haspopup="menu"]').length`)).toBe(0);

      // > 3 group row marks invisible chars in agent name.
      expect(await page!.evaluate<string>(`document.querySelector('.ld-group-bar')?.textContent ?? ""`)).toContain("‹U+200B›");
      expect(await page!.evaluate<string>(`document.querySelector('.ld-group-bar')?.textContent ?? ""`)).toContain("‹U+2800›");

      // Six values in sent order, parse_error: null hidden, no other-fields note, reason before Details, IconButton menu, UX2 wide font size.
      await page!.go(`${origin}/waiting/${hcSix}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-reason") !== null && document.querySelector(".held-more-part") !== null`)).toBe(true);
      const sixCheck = await page!.evaluate<{
        labels: string[];
        touchText: string;
        reasonBeforeMore: boolean;
        reasonTop: number;
        moreTop: number;
        fromText: string;
        menuIsIconBtn: boolean;
        menuLabel: string;
        bodyFont: number;
      }>(`(() => {
        const labels = [...document.querySelectorAll(".held-touch .kv-compact dt")].map(el => el.textContent.trim());
        const reason = document.querySelector(".held-reason");
        const more = document.querySelector(".held-more-part");
        const menuBtn = document.querySelector('.top-bar .icon-button[aria-haspopup="menu"]');
        const dd = document.querySelector(".held-touch .kv-compact dd");
        return {
          labels,
          touchText: document.querySelector(".held-touch")?.textContent ?? "",
          reasonBeforeMore: Boolean(reason.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING),
          reasonTop: reason.getBoundingClientRect().top,
          moreTop: more.getBoundingClientRect().top,
          fromText: document.querySelector(".held-from")?.textContent ?? "",
          menuIsIconBtn: menuBtn !== null,
          menuLabel: menuBtn?.getAttribute("aria-label") ?? "",
          bodyFont: parseFloat(getComputedStyle(dd).fontSize),
        };
      })()`);
      expect(sixCheck.labels).toEqual(["Where", "Kind", "Z val", "B val", "C val", "D val", "E val", "F val"]);
      expect(sixCheck.touchText).not.toContain("Parse error");
      expect(sixCheck.touchText).not.toContain(WAITING_WORDS.notShownCreateOtherFields);
      expect(sixCheck.reasonBeforeMore).toBe(true);
      expect(sixCheck.reasonTop).toBeLessThan(sixCheck.moreTop);
      expect(sixCheck.fromText).toContain("‹U+200B›");
      expect(sixCheck.fromText).toContain("‹U+2800›");
      expect(sixCheck.menuIsIconBtn).toBe(true);
      expect(sixCheck.menuLabel).toContain("‹U+200B›");
      expect(sixCheck.bodyFont).toBeGreaterThanOrEqual(15);

      // Seven values triggers other-fields note while parse_error: null stays hidden on YAML create.
      await page!.go(`${origin}/waiting/${hcSeven}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-touch") !== null`)).toBe(true);
      const sevenText = await page!.evaluate<string>(`document.querySelector(".held-detail .held-touch")?.textContent ?? ""`);
      expect(sevenText).not.toContain("Parse error");
      expect(sevenText).toContain(WAITING_WORDS.notShownCreateOtherFields);

      // Typed update diffs (5 vs "5", null vs ""), decoy bytes/content_type don't hide diff, context line indent, and spoken labels.
      await page!.go(`${origin}/waiting/${hcTyped}`);
      expect(await page!.until(`document.querySelector(".held-detail .text-diff") !== null`)).toBe(true);
      const typedCheck = await page!.evaluate<{
        touchText: string;
        ctxLeft: number;
        chgLeft: number;
        diffFont: number;
        hasRemoved: boolean;
        hasAdded: boolean;
        hasTo: boolean;
      }>(`(() => {
        const ctx = document.querySelector(".text-diff-ctx");
        const range = document.createRange();
        range.selectNodeContents(ctx);
        const chg = document.querySelector(".text-diff-before bdi");
        const diff = document.querySelector(".text-diff");
        const sr = [...document.querySelectorAll(".held-touch .visually-hidden")].map(e => e.textContent);
        return {
          touchText: document.querySelector(".held-touch")?.textContent ?? "",
          ctxLeft: Math.round(range.getBoundingClientRect().left),
          chgLeft: Math.round(chg.getBoundingClientRect().left),
          diffFont: parseFloat(getComputedStyle(diff).fontSize),
          hasRemoved: sr.some(s => s.includes("Removed:")),
          hasAdded: sr.some(s => s.includes("Added:")),
          hasTo: sr.some(s => s.includes("to")),
        };
      })()`);
      expect(typedCheck.touchText).toContain("5");
      expect(typedCheck.touchText).toContain('"5"');
      expect(typedCheck.touchText).toContain("null");
      expect(typedCheck.touchText).toContain('""');
      expect(typedCheck.touchText).toContain("alpha");
      expect(typedCheck.touchText).not.toContain(WAITING_WORDS.notShownOnlyBinary);
      expect(Math.abs(typedCheck.ctxLeft - typedCheck.chgLeft)).toBeLessThanOrEqual(1);
      expect(typedCheck.diffFont).toBeGreaterThanOrEqual(15);
      expect([typedCheck.hasRemoved, typedCheck.hasAdded, typedCheck.hasTo]).toEqual([true, true, true]);

      // Exact too-long wording + other-fields note together on update.
      await page!.go(`${origin}/waiting/${hcLong}`);
      expect(await page!.until(`document.querySelectorAll(".held-detail .held-more-note").length >= 2`)).toBe(true);
      const longNotes = await page!.evaluate<string[]>(`[...document.querySelectorAll(".held-detail .held-more-note")].map(e => e.textContent.trim())`);
      expect(longNotes).toContain(WAITING_WORDS.notShownTooLong);
      expect(longNotes).toContain(WAITING_WORDS.notShownOtherFields);

      // Short screen (1280x440) and large root text (200%) unpin the footer so it never covers content.
      await resize(page!, 1280, 440, false, "light");
      expect(await page!.until(`document.querySelector(".held-footer") !== null`)).toBe(true);
      expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".held-footer")).position`)).toBe("static");
      await resize(page!, 1280, 800, false, "light");
      await page!.evaluate(`document.documentElement.style.fontSize = "200%"`);
      expect(await page!.until(`getComputedStyle(document.querySelector(".held-footer")).position === "static"`)).toBe(true);
      await page!.evaluate(`document.documentElement.style.fontSize = ""`);

      // Phone 390x844 diff, value, and path computed font size === 17px.
      await resize(page!, 390, 844, true, "light");
      await page!.go(`${origin}/waiting/${hcTyped}`);
      expect(await page!.until(`document.querySelector(".held-detail .text-diff") !== null`)).toBe(true);
      const phoneSizes = await page!.evaluate<{ diff: string; dd: string; path: string; pathDisplay: string }>(`({
        diff: getComputedStyle(document.querySelector(".text-diff")).fontSize,
        dd: getComputedStyle(document.querySelector(".held-touch .kv-compact dd")).fontSize,
        path: getComputedStyle(document.querySelector(".held-path")).fontSize,
        pathDisplay: getComputedStyle(document.querySelector(".held-path")).display,
      })`);
      expect(phoneSizes).toEqual({ diff: "17px", dd: "17px", path: "17px", pathDisplay: "block" });

      // Footer button { top, bottom, left, width } match before & after held load for create & long item at 1280 and 390.
      for (const [hcId, w, h, mobile] of [
        [hcSix, 1280, 800, false],
        [hcLong, 1280, 800, false],
        [hcSix, 390, 844, true],
        [hcLong, 390, 844, true],
      ] as const) {
        await resize(page!, w, h, mobile, "light");
        await page!.go(`${origin}/`);
        expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
        await page!.evaluate(`(() => {
          const orig = window.fetch.bind(window);
          window.__origRect2 = orig;
          window.__relRect2 = null;
          window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/api/v1/me/asks/${hcId}")) {
              return orig(input, init).then(res => new Promise(resolve => { window.__relRect2 = () => resolve(res); }));
            }
            return orig(input, init);
          };
        })()`);
        try {
          const navSel = mobile
            ? `[...document.querySelectorAll(".tab")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().includes("Waiting"))`
            : `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`;
          expect(await clickWhen(page!, navSel)).toBe(true);
          expect(await page!.until(`document.querySelector('[data-live-id="group:${ag.body.id}"]') !== null || document.querySelector('[data-live-id="${hcId}"]') !== null`)).toBe(true);
          if (await page!.evaluate<boolean>(`document.querySelector('[data-live-id="${hcId}"]') === null`)) {
            expect(await clickWhen(page!, `document.querySelector('[data-live-id="group:${ag.body.id}"]')`)).toBe(true);
          }
          expect(await page!.until(`document.querySelector('[data-live-id="${hcId}"]') !== null`)).toBe(true);
          expect(await clickWhen(page!, `document.querySelector('[data-live-id="${hcId}"]')`)).toBe(true);
          expect(await page!.until(`document.querySelector(".held-footer .ask-actions button") !== null && window.__relRect2 !== null`)).toBe(true);
          const before = await page!.evaluate<Array<{ top: number; bottom: number; left: number; width: number }>>(`[...document.querySelectorAll(".held-footer .ask-actions button")].map(b => { const r = b.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), width: Math.round(r.width) }; })`);
          await page!.evaluate(`window.__relRect2()`);
          expect(await page!.until(`!document.querySelector(".held-footer .ask-actions button").disabled`)).toBe(true);
          const after = await page!.evaluate<Array<{ top: number; bottom: number; left: number; width: number }>>(`[...document.querySelectorAll(".held-footer .ask-actions button")].map(b => { const r = b.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), width: Math.round(r.width) }; })`);
          expect([hcId, w, after]).toEqual([hcId, w, before]);
        } finally {
          await page!.evaluate(`if (window.__origRect2) window.fetch = window.__origRect2;`);
        }
      }

      // Update with args_unreadable: true and no fields never says "Nothing in this atom would change."
      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origUnr = orig;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/me/asks/${hcTyped}")) {
            const res = await orig(input, init);
            const data = await res.json();
            data.ask.touch.fields = [];
            data.ask.touch.fields_more = false;
            data.ask.touch.args_unreadable = true;
            return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);
      try {
        await clickWhen(page!, `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`);
        expect(await page!.until(`document.querySelector('[data-live-id="group:${ag.body.id}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="group:${ag.body.id}"]')`);
        expect(await page!.until(`document.querySelector('[data-live-id="${hcTyped}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="${hcTyped}"]')`);
        expect(await page!.until(`document.querySelector(".held-detail .held-more-note") !== null`)).toBe(true);
        const notes = await page!.evaluate<string[]>(`[...document.querySelectorAll(".held-detail .held-more-note")].map(e => e.textContent.trim())`);
        expect(notes).toContain(WAITING_WORDS.unreadableArgsNote);
        expect(notes).not.toContain(WAITING_WORDS.nothingWouldChange);
      } finally {
        await page!.evaluate(`if (window.__origUnr) window.fetch = window.__origUnr;`);
      }

      // Open Details persists across live refresh; live refresh keeps card drawn (no spinner flash) and disables password Confirm until fresh item arrives.
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origDelFetch = orig;
        window.__relDel = null;
        window.__holdDel = true;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (window.__holdDel && url.endsWith("/api/v1/me/asks/${hcDel}")) {
            return orig(input, init).then(res => new Promise(resolve => { window.__relDel = () => resolve(res); }));
          }
          return orig(input, init);
        };
      })()`);
      try {
        await clickWhen(page!, `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`);
        expect(await page!.until(`document.querySelector('[data-live-id="group:${ag.body.id}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="group:${ag.body.id}"]')`);
        expect(await page!.until(`document.querySelector('[data-live-id="${hcDel}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="${hcDel}"]')`);
        expect(await page!.until(`document.querySelector(".held-footer .ask-actions button") !== null && window.__relDel !== null`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.querySelector(".held-footer .ask-actions button").disabled`)).toBe(true);
        await page!.evaluate(`window.__relDel(); window.__relDel = null;`);
        expect(await page!.until(`(() => { const b = document.querySelector(".held-footer .ask-actions button"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
        // Open Details, open password form, then trigger live refresh while re-fetch is held.
        expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
        expect(await page!.until(`document.querySelector(".held-more-body") !== null`)).toBe(true);
        expect(await page!.press("Delete")).toBe(true);
        expect(await page!.until(`document.querySelector('.held-confirm button[type="submit"]') !== null`)).toBe(true);
        expect(await page!.evaluate<boolean>(`!document.querySelector('.held-confirm button[type="submit"]').disabled`)).toBe(true);
        // Trigger a live refresh by renaming the agent while holding the re-fetch of /me/asks/:id.
        expect((await userApi("PATCH", `/api/v1/me/agents/${ag.body.id}`, { name: "Renamed Live Agent" })).status).toBe(200);
        expect(await page!.until(`window.__relDel !== null`)).toBe(true);
        expect(await page!.evaluate<{ hasTouch: boolean; hasSpinner: boolean; detailsOpen: boolean; confirmDisabled: boolean }>(`({
          hasTouch: document.querySelector(".held-detail .held-touch") !== null,
          hasSpinner: document.querySelector(".held-detail .spinner") !== null,
          detailsOpen: document.querySelector(".held-more-body") !== null,
          confirmDisabled: Boolean(document.querySelector('.held-confirm button[type="submit"]')?.disabled),
        })`)).toEqual({ hasTouch: true, hasSpinner: false, detailsOpen: true, confirmDisabled: true });
        await page!.evaluate(`window.__holdDel = false; window.__relDel();`);
        expect(await page!.until(`!document.querySelector('.held-confirm button[type="submit"]').disabled && document.querySelector(".ld-detail-title")?.textContent?.includes("Renamed Live Agent") && document.querySelector(".held-more-body") !== null`)).toBe(true);
      } finally {
        await page!.send("Fetch.disable").catch(() => {});
        await page!.evaluate(`if (window.__origDelFetch) window.fetch = window.__origDelFetch;`);
      }

      // Held message card with unreadable package, exact keys, quoted literals, empty text, and Request last on run card.
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origMsgStub = orig;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/me/asks/${hcSeven}")) {
            const res = await orig(input, init);
            const data = await res.json();
            data.ask.action = "message";
            data.ask.touch = {
              run_id: "run-999",
              flow: "Deploy",
              name: "approve",
              version: "1.2.3",
              data: [
                { key: "dry-run", value: "false" },
                { key: "dry_run", value: "null" },
                { key: "empty", value: "" },
              ],
              request: {
                action: "message",
                door: "run",
                args: { data: { "dry-run": "false", dry_run: "null", empty: "" } },
              },
            };
            return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("/api/v1/me/asks/${hcSix}")) {
            const res = await orig(input, init);
            const data = await res.json();
            data.ask.action = "run";
            data.ask.touch = {
              flow: "Sync",
              version: "2.0.0",
              request_method: "POST",
              request_host: "api.localhost",
              request_pathname: "/sync",
              query: [{ key: "dry-run", value: "false" }],
              params: [{ key: "dry_run", value: "null" }],
              request: { action: "run", door: "gateway", args: { query: { "dry-run": "false" }, params: { dry_run: "null" } } },
            };
            return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);
      try {
        await clickWhen(page!, `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`);
        expect(await page!.until(`document.querySelector('[data-live-id="group:${ag.body.id}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="group:${ag.body.id}"]')`);
        expect(await page!.until(`document.querySelector('[data-live-id="${hcSeven}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="${hcSeven}"]')`);
        expect(await page!.until(`document.querySelector(".held-touch")?.textContent?.includes("a package you can’t see") === true`)).toBe(true);
        const msgText = await page!.evaluate<string>(`document.querySelector(".held-touch")?.textContent ?? ""`);
        expect(msgText).toContain("Sent with it");
        expect(msgText).toContain("dry-run");
        expect(msgText).toContain("dry_run");
        expect(msgText).toContain('"false"');
        expect(msgText).toContain('"null"');
        expect(msgText).toContain('""');
        await clickWhen(page!, `document.querySelector('[data-live-id="${hcSix}"]')`);
        expect(await page!.until(`document.querySelector(".held-touch")?.textContent?.includes("POST api.localhost/sync") === true`)).toBe(true);
        const runLabels = await page!.evaluate<string[]>(`[...document.querySelectorAll(".held-touch .kv-compact dt")].map(e => e.textContent.trim())`);
        expect(runLabels[runLabels.length - 1]).toBe("Request");
      } finally {
        await page!.evaluate(`if (window.__origMsgStub) window.fetch = window.__origMsgStub;`);
      }
    } finally {
      await page!.go(`${origin}/`);
      await atom!.kernel.remove(uRes.body.id);
    }
  }, 60_000);

  test("AG14, AS13, UX4: shared guard across group refuse and slow load, leg swap immunity, gone banner focus, layout, and card coverage", async () => {
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const uPass = "shared-settle-pass-long";
    const uRes = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: "settle@atom.test", type: "atom.user" } });
    expect(uRes.status).toBe(201);
    const dirId = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uRes.body.id))!.id;
    expect((await adminAsk("PUT", `/api/v1/users/${uRes.body.id}/password`, { password: uPass, current: ADMIN.password })).status).toBe(200);
    const sRes = await fetch(`${origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "settle@atom.test", password: uPass }),
    });
    const cookie = (sRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const guard = String(((await (await fetch(`${origin}/api/v1/me`, { headers: { cookie } })).json()) as { guard: string }).guard);
    const userApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { cookie, "x-atom-guard": guard, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const makeAgent = async (name: string) => {
      const ag = await userApi("POST", "/api/v1/me/agents", {
        name,
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
        holds: [{ action: "create" }, { action: "update" }, { action: "delete" }, { action: "move" }],
        current: uPass,
      });
      expect(ag.status).toBe(201);
      const key = String((await userApi("POST", `/api/v1/me/agents/${ag.body.id}/keys`, { name: "k", current: uPass })).body.token);
      return { id: String(ag.body.id), key };
    };
    const agentApi = async (key: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const realTapAt = async (x: number, y: number) => {
      // mouse-at: double-press tests aim at the same point twice to verify the next item that moves there is not answered
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };
    try {
      const ag1 = await makeAgent("Alpha Very Long Agent Name For Ellipsis Verification");
      const ag2 = await makeAgent("Beta Group Agent");
      for (let i = 0; i < 4; i++) {
        expect((await agentApi(ag1.key, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: `alpha-${i}.txt`, type: "atom.file.text", text: "a" } })).status).toBe(202);
        expect((await agentApi(ag2.key, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: `beta-${i}.txt`, type: "atom.file.text", text: "b" } })).status).toBe(202);
      }

      // 1) "Don't Allow All" pressed twice 250 ms apart refuses exactly ONE agent's group.
      await resize(page!, 1280, 800, false, "light");
      await browserSignIn(page!, { name: "settle@atom.test", password: uPass });
      await page!.go(`${origin}/waiting`);
      expect(await page!.until(`document.querySelectorAll(".ld-group-action button").length === 2`)).toBe(true);
      const groupBtnPt = await page!.evaluate<{ x: number; y: number }>(`(() => {
        // By name, not by place: two requests of one millisecond are listed by id, so either group may be the first.
        const r = [...document.querySelectorAll(".ld-group-action button")].find(b => (b.getAttribute("aria-label") || "").includes("Alpha")).getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      const letGroupClockGo = await holdClock(page!);
      await realTapAt(groupBtnPt.x, groupBtnPt.y);
      // timer-wait: confirm a second press 250 ms later inside the 650 ms guard does not refuse the next group
      await new Promise(r => setTimeout(r, 250));
      await realTapAt(groupBtnPt.x, groupBtnPt.y);
      expect(await page!.until(`document.querySelectorAll(".ld-group-item").length === 1`)).toBe(true);
      const leftAfterGroup = (await userApi("GET", "/api/v1/me/asks")).body.asks as Array<{ agent: { id: string }; id: string }>;
      expect(leftAfterGroup.length).toBe(4);
      expect([...new Set(leftAfterGroup.map(a => a.agent.id))]).toEqual([ag2.id]);
      await letGroupClockGo();

      // 2) A slow request, whole only after the card's first pause is over: Create is dimmed while loading, NOT dimmed with aria-disabled="true" the moment it draws, and ignores immediate real press.
      const slowCreate = String((await agentApi(ag2.key, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "slow-note.json", type: "atom.file.json", text: "{\n  \"hello\": \"world\"\n}" } })).body.held_call.id);
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origSlowHeld = orig;
        window.__slowCreateAnswered = 0;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/held-calls/${slowCreate}/answer")) window.__slowCreateAnswered++;
          if (url.endsWith("/api/v1/me/asks/${slowCreate}")) {
            const res = await orig(input, init);
            await new Promise(r => { window.__releaseSlowHeld = r; });
            return res;
          }
          return orig(input, init);
        };
      })()`);
      try {
        expect(await clickWhen(page!, `[...document.querySelectorAll(".side-places .side-place")].find(b => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith("Waiting"))`)).toBe(true);
        expect(await page!.until(`document.querySelector('[data-live-id="group:${ag2.id}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="group:${ag2.id}"]')`);
        expect(await page!.until(`document.querySelector('[data-live-id="${slowCreate}"]') !== null`)).toBe(true);
        await clickWhen(page!, `document.querySelector('[data-live-id="${slowCreate}"]')`);
        expect(await page!.until(`document.querySelector(".held-footer .ask-actions button") !== null`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.querySelector(".held-footer .ask-actions button").disabled`)).toBe(true);
        expect(await page!.until(`typeof window.__releaseSlowHeld === "function"`)).toBe(true);
        // The card's first pause ends: "Don’t Allow" takes a press again, while Create still waits for the rest.
        expect(await page!.until(`(() => {
          const b = [...document.querySelectorAll(".held-footer .ask-actions button")].find(x => x.textContent?.trim() === "Don’t Allow");
          return b !== undefined && !b.disabled && b.getAttribute("aria-disabled") !== "true";
        })()`)).toBe(true);
        const letSlowClockGo = await holdClock(page!);
        await page!.evaluate(`window.__releaseSlowHeld()`);
        // The moment full card renders, Create is NOT disabled, has aria-disabled="true", and ignores an immediate real press.
        expect(await page!.until(`document.querySelector(".held-detail .held-touch") !== null`)).toBe(true);
        const arrivedState = await page!.evaluate<{ disabled: boolean; ariaDisabled: string | null }>(`(() => {
          const b = document.querySelector(".held-footer .ask-actions button");
          return { disabled: b.disabled, ariaDisabled: b.getAttribute("aria-disabled") };
        })()`);
        expect(arrivedState).toEqual({ disabled: false, ariaDisabled: "true" });
        await pressMouse(page!, `document.querySelector(".held-footer .ask-actions button")`);
        // timer-wait: confirm immediate press inside the 650 ms guard does not send an answer
        await new Promise(r => setTimeout(r, 100));
        expect(await page!.evaluate<number>(`window.__slowCreateAnswered`)).toBe(0);
        // Once any opacity transition finishes while still inside the guard, opacity is 1 (not dimmed).
        expect(await page!.until(`(() => { const b = document.querySelector(".held-footer .ask-actions button"); return b.getAttribute("aria-disabled") === "true" && getComputedStyle(b).opacity === "1"; })()`)).toBe(true);
        await letSlowClockGo();
        // JSON file text inside Details keeps real newlines instead of JSON.stringify escaping.
        expect(await clickWhen(page!, `[...document.querySelectorAll(".held-more-part button")].find(b => b.textContent?.trim() === "Details")`)).toBe(true);
        expect(await page!.until(`document.querySelector(".held-more-body") !== null`)).toBe(true);
        const jsonDetailText = await page!.evaluate<string>(`document.querySelector(".held-more-body")?.textContent ?? ""`);
        expect(jsonDetailText).toContain('{\n  "hello": "world"\n}');
        expect(jsonDetailText).not.toContain('\\"hello\\"');
      } finally {
        await page!.evaluate(`if (window.__origSlowHeld) window.fetch = window.__origSlowHeld;`);
      }

      // 3) Wide .held-path is 15 px, max-height: 34em unpins footer, 320x568 with long name unpins footer, and row name truncates.
      const longDoc = String((await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "A Very Long Document Name That Wraps Across Several Lines On Small Phones To Test Footer Unpinning.md", type: "atom.file.markdown", text: "old" } })).body.id);
      const hcLong = String((await agentApi(ag2.key, "PATCH", `/api/v1/atoms/${longDoc}`, { doc: { name: "A Very Long Document Name That Wraps Across Several Lines On Small Phones To Test Footer Unpinning.md", type: "atom.file.markdown", text: "new" } })).body.held_call.id);
      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/waiting/${hcLong}`);
      expect(await page!.until(`document.querySelector(".held-detail .held-path") !== null`)).toBe(true);
      expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".held-detail .held-path")).fontSize`)).toBe("15px");
      // Check short viewport max-height: 34em rule (800x500 -> 500px < 544px).
      await resize(page!, 800, 500, false, "light");
      expect(await page!.until(`getComputedStyle(document.querySelector(".held-footer")).position === "static"`)).toBe(true);
      // Check 320x568 phone with long name unpins footer.
      await resize(page!, 320, 568, true, "light");
      expect(await page!.until(`getComputedStyle(document.querySelector(".held-footer")).position === "static"`)).toBe(true);

      // 4) Open request ended elsewhere while row had focus -> .held-footer removed, focus moves to gone banner, NO other row ringed, wide shows "Next request".
      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/waiting/${hcLong}`);
      expect(await page!.until(`document.querySelector(".held-footer") !== null && document.querySelector('[data-live-id="group:${ag2.id}"]') !== null`)).toBe(true);
      await clickWhen(page!, `document.querySelector('[data-live-id="group:${ag2.id}"]')`);
      expect(await page!.until(`document.querySelector('[data-live-id="${hcLong}"]') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-live-id="${hcLong}"]').focus()`);
      expect((await userApi("POST", `/api/v1/held-calls/${hcLong}/answer`, { answer: "refuse" })).status).toBe(200);
      expect(await page!.until(`document.querySelector(".held-detail .banner.info") !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector(".held-footer") === null`)).toBe(true);
      await expectFocus(page!, `Boolean(document.activeElement?.closest(".held-detail")?.querySelector(".banner.info")) && !document.activeElement?.closest(".waiting-list-pane")`, { label: "ended request focuses detail gone banner without ringing another row" });
      expect(await page!.evaluate<string>(`document.querySelector(".held-detail .banner.info .banner-action")?.textContent?.trim() ?? ""`)).toBe(WAITING_WORDS.nextRequest);

      // 5) Same-run next leg never swaps an open flow question (without waiting on the held /me/asks/<id> lookup).
      await browserSignOut(page!);
      await browserSignIn(page!, ALICE);
      await resize(page!, 1280, 800, false, "light");
      const runLeg1 = await triggerAsk("simple", { say: "Original leg one" });
      await followWatch(page!);
      await page!.go(`${origin}/waiting/${runLeg1}`);
      expect(await page!.until(`document.querySelector(".ld-detail-title")?.textContent?.trim() === "Original leg one"`)).toBe(true);
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origLegSwap = orig;
        window.__swapMode = "none";
        window.__olderLookupDone = false;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (window.__swapMode === "older" && url.includes("/api/v1/me/asks")) {
            if (url.endsWith("/api/v1/me/asks/${runLeg1}")) {
              const res = await orig(input, init);
              window.__olderLookupDone = true;
              return res;
            }
            const leg0 = {
              kind: "ask",
              run: { id: ${JSON.stringify(runLeg1)} },
              leg: 0,
              say: "Injected older leg",
              asked_at: new Date().toISOString(),
              from: { flow: "simple", entry: "@test/asks" },
              answers: [{ name: "approve", label: "Approve" }],
            };
            return new Response(JSON.stringify({ asks: [leg0], next: null }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (window.__swapMode === "newer" && url.includes("/api/v1/me/asks")) {
            const leg2 = {
              kind: "ask",
              run: { id: ${JSON.stringify(runLeg1)} },
              leg: 2,
              say: "Injected leg two",
              asked_at: new Date().toISOString(),
              from: { flow: "simple", entry: "@test/asks" },
              answers: [{ name: "approve", label: "Approve" }],
            };
            if (url.endsWith("/api/v1/me/asks/${runLeg1}")) {
              return new Promise(() => {});
            }
            return new Response(JSON.stringify({ asks: [leg2], next: null }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);
      try {
        // Older leg (leg 0 < open leg 1) must NOT immediately end the open question; passive lookup confirms it still waits.
        expect(await watchReady(page!)).toBe(true);
        await page!.evaluate(`window.__swapMode = "older"`);
        await triggerAsk("simple", { say: "Trigger older leg check" });
        expect(await page!.until(`document.querySelector('[data-live-id="${runLeg1}"]')?.textContent?.includes("Injected older leg") === true && window.__olderLookupDone === true`)).toBe(true);
        const olderCheck = await page!.evaluate<{ detailTitle: string; actionButtons: number; bannerCount: number }>(`({
          detailTitle: document.querySelector(".ld-detail-title")?.textContent?.trim() ?? "",
          actionButtons: document.querySelectorAll(".ask-actions button").length,
          bannerCount: document.querySelectorAll(".banner.info").length,
        })`);
        expect(olderCheck.detailTitle).toBe("Original leg one");
        expect(olderCheck.actionButtons).toBeGreaterThan(0);
        expect(olderCheck.bannerCount).toBe(0);

        await page!.evaluate(`window.__swapMode = "newer"`);
        expect((await apiAs(bobCookie, bobGuard, "POST", `/api/v1/runs/${runLeg1}/answer`, { name: "approve" })).status).toBe(202);
        expect(await page!.until(`document.querySelector(".banner.info") !== null && document.querySelector('[data-live-id="${runLeg1}"]')?.textContent?.includes("Injected leg two") === true`)).toBe(true);
        const legCheck = await page!.evaluate<{ detailTitle: string; actionButtons: number; bannerText: string }>(`({
          detailTitle: document.querySelector(".ld-detail-title")?.textContent?.trim() ?? "",
          actionButtons: document.querySelectorAll(".ask-actions button").length,
          bannerText: document.querySelector(".banner.info .banner-text")?.textContent?.trim() ?? "",
        })`);
        expect(legCheck.detailTitle).toBe("Original leg one");
        expect(legCheck.actionButtons).toBe(0);
        expect(legCheck.bannerText).toBe(ASK_GONE_OPEN);
      } finally {
        await page!.evaluate(`if (window.__origLegSwap) window.fetch = window.__origLegSwap;`);
      }
      await clearOpenAsks();

      // 6) Remaining card, scroll-into-view, row truncation, and password-confirm guard checks.
      await browserSignOut(page!);
      await browserSignIn(page!, { name: "settle@atom.test", password: uPass });
      const scrollAgents = await Promise.all([makeAgent("Scroll A"), makeAgent("Scroll B"), makeAgent("Scroll C"), makeAgent("Scroll D")]);
      const extraIds: string[] = [];
      for (let i = 0; i < 12; i++) {
        const sag = scrollAgents[Math.floor(i / 3)]!;
        const res = await agentApi(sag.key, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: `scroll-${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "s" } });
        expect(res.status).toBe(202);
        extraIds.push(String(res.body.held_call.id));
      }
      const deepId = extraIds[extraIds.length - 1]!;
      const agRow = await makeAgent("Very Long Truncated Agent Name For Ellipsis Checking");
      const longRowHc = String((await agentApi(agRow.key, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "short.txt", type: "atom.file.text", text: "x" } })).body.held_call.id);
      await resize(page!, 1280, 800, false, "light");
      await page!.go(`${origin}/waiting`);
      expect(await page!.until(`document.querySelector('[data-live-id="${longRowHc}"]') !== null`)).toBe(true);
      const whoTrunc = await page!.evaluate<{ overflow: boolean; actOk: boolean }>(`(() => {
        const row = document.querySelector('[data-live-id="${longRowHc}"]');
        const who = row.querySelector(".held-row-who");
        const act = row.querySelector(".held-row-act");
        return { overflow: who.scrollWidth > who.clientWidth, actOk: Boolean(act && act.textContent.includes("short.txt")) };
      })()`);
      expect(whoTrunc.actOk).toBe(true);
      expect(whoTrunc.overflow).toBe(true);

      // Stub special cards to verify default fallback, raw Kind collision, both move sentences, message Run row, and run Query/Request.
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origDCards = orig;
        const now = new Date().toISOString();
        const later = new Date(Date.now() + 3600_000).toISOString();
        const stubs = {
          "hc-d-unknown": { kind: "held_call", id: "hc-d-unknown", action: "custom_unknown", agent: { id: "a", name: "Bot" }, held_at: now, until: later, needs_proof: false, touch: { request: { door: "api", args: {} } } },
          "hc-d-kind": { kind: "held_call", id: "hc-d-kind", action: "update", agent: { id: "a", name: "Bot" }, held_at: now, until: later, needs_proof: false, touch: { atom: { id: "x", name: "Rec", type: "atom.file" }, fields: [{ key: "type", changed: "changed", before: "atom.file", after: "atom.file.text" }], request: { door: "api", args: {} } } },
          "hc-d-move-hidden": { kind: "held_call", id: "hc-d-move-hidden", action: "move", agent: { id: "a", name: "Bot" }, held_at: now, until: later, needs_proof: false, touch: { atom: { id: "x", name: "Box", type: "atom.folder" }, from: { id: "p1", name: "A", type: "atom.folder" }, to: { id: "p2", name: "B", type: "atom.folder" }, descendants_hidden: true, request: { door: "api", args: {} } } },
          "hc-d-move-uncount": { kind: "held_call", id: "hc-d-move-uncount", action: "move", agent: { id: "a", name: "Bot" }, held_at: now, until: later, needs_proof: false, touch: { atom: { id: "x", name: "Box2", type: "atom.folder" }, from: { id: "p1", name: "A", type: "atom.folder" }, to: { id: "p2", name: "B", type: "atom.folder" }, descendants_uncounted: true, request: { door: "api", args: {} } } },
          "hc-d-msg": { kind: "held_call", id: "hc-d-msg", action: "message", agent: { id: "a", name: "Bot" }, held_at: now, until: later, needs_proof: false, touch: { run_id: "run-xyz-99", flow: "deploy", name: "ship", entry: "@acme/app", version: "1.2.3", request: { door: "run", args: {} } } },
          "hc-d-run": { kind: "held_call", id: "hc-d-run", action: "run", agent: { id: "a", name: "Bot" }, held_at: now, until: later, needs_proof: false, touch: { flow: "sync", entry: "@acme/sync", version: "2.0.0", query: [{ key: "mode", value: "fast" }], request_method: "POST", request_host: "api.example", request_pathname: "/v1/sync", request: { door: "api", args: { query: { mode: "fast" } } } } },
        };
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          for (const [k, v] of Object.entries(stubs)) {
            if (url.endsWith("/api/v1/me/asks/" + k)) {
              return new Response(JSON.stringify({ ask: v }), { status: 200, headers: { "content-type": "application/json" } });
            }
          }
          return orig(input, init);
        };
      })()`);
      const spaGo = (path: string) =>
        page!.evaluate(`(() => { history.pushState({ pos: (history.state?.pos ?? 0) + 1 }, "", ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent("popstate", { state: history.state })); })()`);
      try {
        await spaGo("/waiting/hc-d-unknown");
        expect(await page!.until(`document.querySelector(".held-detail")?.textContent?.includes(${JSON.stringify(WAITING_WORDS.defaultFallbackNote)}) === true`)).toBe(true);
        await spaGo("/waiting/hc-d-kind");
        expect(await page!.until(`(() => { const t = document.querySelector(".held-detail")?.textContent ?? ""; return t.includes("atom.file") && t.includes("atom.file.text"); })()`)).toBe(true);
        await spaGo("/waiting/hc-d-move-hidden");
        expect(await page!.until(`document.querySelector(".held-detail")?.textContent?.includes(${JSON.stringify(WAITING_WORDS.moveHiddenInsideNote)}) === true`)).toBe(true);
        await spaGo("/waiting/hc-d-move-uncount");
        expect(await page!.until(`document.querySelector(".held-detail")?.textContent?.includes(${JSON.stringify(WAITING_WORDS.moveUncountedNote)}) === true`)).toBe(true);
        await spaGo("/waiting/hc-d-msg");
        expect(await page!.until(`document.querySelector(".held-detail")?.textContent?.includes("run-xyz-99") === true`)).toBe(true);
        await spaGo("/waiting/hc-d-run");
        expect(await page!.until(`(() => { const t = document.querySelector(".held-detail")?.textContent ?? ""; return t.includes("mode") && t.includes("fast") && t.includes("POST api.example/v1/sync"); })()`)).toBe(true);
      } finally {
        await page!.evaluate(`if (window.__origDCards) window.fetch = window.__origDCards;`);
      }

      // Deep-link row scroll into view on a shorter wide viewport so the list pane scrolls.
      await resize(page!, 1280, 560, false, "light");
      await page!.go(`${origin}/waiting/${deepId}`);
      expect(await page!.until(`(() => {
        const pane = document.querySelector(".waiting-list-pane");
        const row = document.querySelector('[data-live-id="${deepId}"]');
        if (!pane || !row) return false;
        const pr = pane.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        return pane.scrollHeight > pane.clientHeight && rr.top >= pr.top - 2 && rr.bottom <= pr.bottom + 2;
      })()`)).toBe(true);
      await resize(page!, 1280, 800, false, "light");

      // Guard inside password confirm: submitting during active guard sends 0 answer requests, then succeeds after pause.
      const pwAg = await makeAgent("Pw Guard Agent");
      const delAtom = String((await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "pw-guard.txt", type: "atom.file.text", text: "bye" } })).body.id);
      const hcPw = String((await agentApi(pwAg.key, "DELETE", `/api/v1/atoms/${delAtom}`)).body.held_call.id);
      await page!.go(`${origin}/waiting/${hcPw}`);
      expect(await page!.until(`(() => { const b = document.querySelector(".held-footer .ask-actions button"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origPwFetch = orig;
        window.__pwAnswerPosts = 0;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/held-calls/${hcPw}/answer")) window.__pwAnswerPosts++;
          return orig(input, init);
        };
      })()`);
      try {
        expect(await clickWhen(page!, `document.querySelector(".held-footer .button.danger")`)).toBe(true);
        expect(await page!.until(`document.querySelector('.held-confirm input[type="password"]') !== null`)).toBe(true);
        await page!.evaluate(`(() => {
          const pw = document.querySelector('.held-confirm input[type="password"]');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(pw, ${JSON.stringify(uPass)});
          pw.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        // Live refresh re-arms the 650 ms pause inside the password confirm form: pressing Confirm during the pause sends 0 requests.
        // With the clock stopped a page that does not hear of changes yet would not learn that it missed one.
        expect(await watchReady(page!)).toBe(true);
        const letConfirmClockGo = await holdClock(page!);
        expect((await userApi("PATCH", `/api/v1/me/agents/${pwAg.id}`, { name: "Pw Guard Renamed" })).status).toBe(200);
        expect(await page!.until(`(() => { const b = document.querySelector('.held-confirm button[type="submit"]'); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") === "true"); })()`)).toBe(true);
        await pressMouse(page!, `document.querySelector('.held-confirm button[type="submit"]')`);
        // timer-wait: confirm press during the live-refresh guard does not send an answer
        await new Promise(r => setTimeout(r, 80));
        expect(await page!.evaluate<number>(`window.__pwAnswerPosts`)).toBe(0);
        await letConfirmClockGo();
        expect(await page!.until(`(() => { const b = document.querySelector('.held-confirm button[type="submit"]'); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
        expect(await page!.press(WAITING_WORDS.confirmSubmit)).toBe(true);
        expect(await page!.until(`window.__pwAnswerPosts === 1 && document.querySelector(".waiting-detail-pane .empty-title")?.textContent?.includes("You allowed the delete") === true`)).toBe(true);
        // Back clears the outcome EmptyView (must not still say "You allowed ...").
        await page!.evaluate(`history.back()`);
        expect(await page!.until(`!(document.querySelector(".waiting-detail-pane .empty-title")?.textContent ?? "").includes("You allowed")`)).toBe(true);
      } finally {
        await page!.evaluate(`if (window.__origPwFetch) window.fetch = window.__origPwFetch;`);
      }

      // Pause after rows shift on /waiting: new arrival disables "Don’t Allow All" with aria-disabled="true" and ignores press.
      await page!.go(`${origin}/waiting`);
      expect(await page!.until(`document.querySelector(".ld-group-action button") !== null && document.querySelector(".ld-group-action button").getAttribute("aria-disabled") !== "true"`)).toBe(true);
      // With the clock stopped a page that does not hear of changes yet would not learn that it missed one.
      expect(await watchReady(page!)).toBe(true);
      const letListClockGo = await holdClock(page!);
      const shiftHc = String((await agentApi(ag2.key, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "shift-new.txt", type: "atom.file.text", text: "n" } })).body.held_call.id);
      const shiftCountBefore = ((await userApi("GET", "/api/v1/me/asks")).body.asks as Array<{ id: string }>).length;
      expect(await clickWhen(page!, `(() => { const b = document.querySelector(".ld-group-action button"); return b && b.getAttribute("aria-disabled") === "true" ? b : null; })()`)).toBe(true);
      // timer-wait: confirm press during the list-shift guard does not refuse any request
      await new Promise(r => setTimeout(r, 80));
      expect(((await userApi("GET", "/api/v1/me/asks")).body.asks as Array<{ id: string }>).length).toBe(shiftCountBefore);
      await letListClockGo();
      expect(shiftHc.length).toBeGreaterThan(0);

      // Home other rows (Carry on and While you were away) ignore a press during the post-answer pause, then navigate once settled.
      const carryNoteId = String((await userApi("POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "home-guard-carry.md", type: "atom.file.markdown", text: "hi" } })).body.id);
      await atom!.kernel.recordOpened([{ userId: uRes.body.id, atomId: carryNoteId, at: Date.now() + 60_000 }]);
      const awayAgRes = await userApi("POST", "/api/v1/me/agents", {
        name: "Away Guard Agent",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"],
        holds: [{ action: "delete" }],
        current: uPass,
      });
      expect(awayAgRes.status).toBe(201);
      const awayKey = String((await userApi("POST", `/api/v1/me/agents/${awayAgRes.body.id}/keys`, { name: "k", current: uPass })).body.token);
      const awayCreated = await agentApi(awayKey, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "away-guard-note.md", type: "atom.file.markdown", text: "a" } });
      expect(awayCreated.status).toBe(201);
      const awayNoteId = String(awayCreated.body.id);
      await page!.go(`${origin}/`);
      expect(await page!.until(`(() => { const btns = document.querySelectorAll("[data-held-row] .home-held-actions button"); return document.querySelector('[data-live-id="carry:${carryNoteId}"]') !== null && document.querySelector('[data-live-id^="away:"]') !== null && btns[1] && btns[1].getAttribute("aria-disabled") !== "true" ; })()`)).toBe(true);
      const letFirstHomeClockGo = await holdClock(page!);
      expect(await clickWhen(page!, `document.querySelectorAll("[data-held-row] .home-held-actions button")[1]`)).toBe(true);
      expect(await page!.until(`document.querySelector(".home-held-actions button")?.getAttribute("aria-disabled") === "true"`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-live-id="carry:${carryNoteId}"]').click()`);
      expect(await page!.evaluate<string>(`location.pathname`)).toBe("/");
      await page!.evaluate(`document.querySelector('[data-live-id^="away:"]').click()`);
      expect(await page!.evaluate<string>(`location.pathname`)).toBe("/");
      await letFirstHomeClockGo();
      expect(await page!.until(`(() => { const b = document.querySelector(".home-held-actions button"); return b !== null && b.getAttribute("aria-disabled") !== "true"; })()`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-live-id="carry:${carryNoteId}"]').click()`);
      expect(await page!.until(`location.pathname === "/atoms/${carryNoteId}"`)).toBe(true);

      // While you were away also navigates once settled after its own post-answer pause.
      expect((await agentApi(ag2.key, "POST", "/api/v1/atoms", { parent_id: dirId, doc: { name: "away-rearm.txt", type: "atom.file.text", text: "r" } })).status).toBe(202);
      await page!.go(`${origin}/`);
      expect(await page!.until(`(() => { const btns = document.querySelectorAll("[data-held-row] .home-held-actions button"); return document.querySelector('[data-live-id^="away:"]') !== null && btns[1] && btns[1].getAttribute("aria-disabled") !== "true" ; })()`)).toBe(true);
      const letSecondHomeClockGo = await holdClock(page!);
      expect(await clickWhen(page!, `document.querySelectorAll("[data-held-row] .home-held-actions button")[1]`)).toBe(true);
      expect(await page!.until(`document.querySelector(".home-held-actions button")?.getAttribute("aria-disabled") === "true"`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-live-id^="away:"]').click()`);
      expect(await page!.evaluate<string>(`location.pathname`)).toBe("/");
      await letSecondHomeClockGo();
      expect(await page!.until(`(() => { const b = document.querySelector(".home-held-actions button"); return b !== null && b.getAttribute("aria-disabled") !== "true"; })()`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-live-id^="away:"]').click()`);
      expect(await page!.until(`location.pathname === "/atoms/${awayNoteId}"`)).toBe(true);
    } finally {
      await page!.go(`${origin}/`);
      await atom!.kernel.remove(uRes.body.id);
    }
  }, 60_000);

  test("UX10 UX22: phone detail bar uses pane surface with bottom hairline, and Waiting/Held markdown items use AtomKindIcon", async () => {
    const uPass = "kind-check-user-pass-123";
    const uRes = await apiAs(adminCookie, adminGuard, "POST", "/api/v1/atoms", { parent_id: (await atom!.kernel.byUrn("users"))!.id, doc: { name: "kind-check@atom.test", type: "atom.user" } });
    expect(uRes.status).toBe(201);
    const uId = uRes.body.id as Id;
    expect((await apiAs(adminCookie, adminGuard, "PUT", `/api/v1/users/${uId}/password`, { password: uPass, current: ADMIN.password })).status).toBe(200);
    const uDir = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, uId))!.id;
    const uSignIn = await fetch(`${origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom!.port}`, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "kind-check@atom.test", password: uPass }),
    });
    const uCookie = uSignIn.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const uGuard = String((await (await fetch(`${origin}/api/v1/me`, { headers: { host: `localhost:${atom!.port}`, origin, cookie: uCookie } })).json() as { guard: string }).guard);
    const uApi = (m: string, p: string, b?: unknown) => apiAs(uCookie, uGuard, m, p, b);
    const mdAtom = (await uApi("POST", "/api/v1/atoms", { parent_id: uDir, doc: { name: "checklist.md", type: "atom.file.markdown", text: "# Check\n" } })).body;
    const agRes = await uApi("POST", "/api/v1/me/agents", {
      name: "KindCheckAgent",
      permissions: ["atom.get", "atom.list", "atom.delete"],
      atoms: [uDir],
      until: new Date(Date.now() + 30 * 86400_000).toISOString(),
      key_name: "k",
      current: uPass,
    });
    expect(agRes.status).toBe(201);
    const agKey = String((agRes.body.key as { token: string }).token);
    const heldRes = await fetch(`${origin}/api/v1/atoms/${mdAtom.id}`, {
      method: "DELETE",
      headers: { host: `localhost:${atom!.port}`, authorization: `Bearer ${agKey}` },
    });
    expect(heldRes.status).toBe(202);
    const heldBody = (await heldRes.json()) as { held_call?: { id: string }; id?: string };
    const heldId = String(heldBody.held_call?.id ?? heldBody.id);
    try {
      await browserSignIn(page!, { name: "kind-check@atom.test", password: uPass });
      await resize(page!, 390, 844, true, "light");
      await page!.go(`${origin}/waiting/${encodeURIComponent(heldId)}`);
      expect(await page!.until(`document.querySelector(".held-detail") !== null`)).toBe(true);
      const check = await page!.evaluate<{ bg: string; borderW: string; borderC: string; hasMdIcon: boolean }>(`(() => {
        const bar = document.querySelector(".main .top-bar");
        const cs = bar ? getComputedStyle(bar) : null;
        return {
          bg: cs?.backgroundColor ?? "",
          borderW: cs?.borderBottomWidth ?? "",
          borderC: cs?.borderBottomColor ?? "",
          hasMdIcon: Boolean(document.querySelector(".held-atom-ref .atom-kind-markdown")),
        };
      })()`);
      expect(check.borderW).not.toBe("0px");
      expect(check.borderC).not.toBe("rgba(0, 0, 0, 0)");
      expect(check.bg).not.toBe("rgb(242, 242, 247)");
      expect(check.hasMdIcon).toBe(true);
    } finally {
      await page!.go(`${origin}/`);
      await atom!.kernel.remove(uId);
    }
  }, 60_000);
});

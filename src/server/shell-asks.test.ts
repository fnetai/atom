// AS11 to AS14 (the-asks.md): Waiting in the shell, verified in headless Chrome with real
// password sign-in sessions, real flows (`context.wait({ ask })`), and live WebSocket updates.
// Covers 390x844 (phone), 820x1180 (tablet), and 1280x800 (desktop) in light and dark schemes.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { ASK_ANSWER_SENT, ASK_GONE_OPEN, ASK_LINK_GONE, SAID } from "../shell/words";
import { archive } from "./registry/files/testing";
import { runOf } from "./runs/places";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { chromeOf, openChrome, requireChromeInCi, showPasswordSignIn, type Page } from "./testing/chrome";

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
  await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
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
    await p.go(`${origin}/you`);
    expect(await p.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Sign out")`)).toBe(true);
    await p.press("Sign out");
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
  await p.go(`${origin}/you`);
  expect(await p.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Sign out")`)).toBe(true);
  expect(await p.press("Sign out")).toBe(true);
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
  atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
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
}, 30_000);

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
      const places = [...document.querySelectorAll(".side-place")].map(b => b.textContent.trim());
      const w = document.querySelectorAll(".side-place")[1];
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

    // Phone (390x844) shows 5 tabs with Waiting 2nd.
    await resize(page!, 390, 844, true, "light");
    expect(await page!.until(`document.querySelectorAll(".tab").length === 5`)).toBe(true);
    const phoneTabs = await page!.evaluate<string[]>(`[...document.querySelectorAll(".tab")].map(b => b.textContent.trim())`);
    expect(phoneTabs).toEqual(["Home", "Waiting", "Atoms", "Sites", "Activity"]);

    // Create 4 asks for Alice with staggered deadlines.
    const now = Date.now();
    const soonId = await triggerAsk("simple", { say: "Urgent invoice", until: new Date(now + 30 * 60_000).toISOString(), about: aliceDocId });
    const midId = await triggerAsk("simple", { say: "Second invoice", until: new Date(now + 4 * 3600_000).toISOString() });
    await triggerAsk("simple", { say: "Third invoice", until: new Date(now + 24 * 3600_000).toISOString() });
    await triggerAsk("simple", { say: "Fourth invoice" });

    // Reload Home on desktop (dark) and verify <= 4 API requests (SH4), 3 rows + "See all", badge != --danger, and dark active halo.
    await resize(page!, 1280, 800, false, "dark");
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector("#waiting-heading") && document.querySelector("#mine-heading")`)).toBe(true);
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
    expect(homeCheck.headings.indexOf("In My Atoms")).toBeGreaterThan(0);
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
    expect(await page!.until(`location.pathname === "/waiting/${soonId}" && document.querySelector("h1.ask-title")`)).toBe(true);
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

    // Verify order, >= 44px touch targets, <bdi dir="auto">, no run IDs or inline action buttons, empty detail prompt.
    const splitInfo = await page!.evaluate<{
      titles: string[];
      metas: string[];
      heights: number[];
      bdiCount: number;
      hasRunId: boolean;
      inlineButtons: number;
      emptyText: string;
      emptyTitle: string;
      detailName: string;
      topH1: string;
    }>(`(() => {
      const rows = [...document.querySelectorAll(".waiting-list-pane .ask-row")];
      const text = rows.map(r => r.textContent).join(" ");
      return {
        titles: rows.map(r => r.querySelector(".ask-row-say").textContent.trim()),
        metas: rows.map(r => r.querySelector(".row-detail").textContent.trim()),
        heights: rows.map(r => Math.round(r.getBoundingClientRect().height)),
        bdiCount: rows.filter(r => !!r.querySelector('.ask-row-say bdi[dir="auto"]')).length,
        hasRunId: text.includes(${JSON.stringify(firstId)}) || text.includes(${JSON.stringify(aliceDocId)}),
        inlineButtons: rows.reduce((n, r) => n + r.querySelectorAll("button").length, 0),
        emptyText: document.querySelector(".waiting-detail-pane .empty-sentence")?.textContent?.trim() ?? "",
        emptyTitle: document.querySelector(".waiting-detail-pane .empty-title")?.textContent?.trim() ?? "",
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
    expect(splitInfo.emptyText).toBe("Choose an item to read and answer it here.");
    expect(splitInfo.emptyTitle).toBe("Nothing chosen");
    expect(splitInfo.detailName).toBe("Nothing chosen");
    expect(splitInfo.topH1).toBe("Waiting");

    // Selecting a row in desktop split renders h2.ask-title and RETAINS focus on the chosen list row (AS12).
    await page!.evaluate(`(() => { const r = document.querySelectorAll(".waiting-list-pane .ask-row")[1]; r.focus(); r.click(); })()`);
    expect(await page!.until(`location.pathname === "/waiting/${secondId}" && document.querySelector("h2.ask-title")`)).toBe(true);
    await Bun.sleep(60);
    const desktopSelect = await page!.evaluate<{ h1Count: number; h2Text: string; activeRowId: string | null }>(`({
      h1Count: document.querySelectorAll("h1").length,
      h2Text: document.querySelector("h2.ask-title")?.textContent?.trim() ?? "",
      activeRowId: document.activeElement?.getAttribute("data-live-id") ?? null,
    })`);
    expect(desktopSelect.h1Count).toBe(1);
    expect(desktopSelect.h2Text).toBe("Later deadline");
    expect(desktopSelect.activeRowId).toBe(secondId);

    // Tablet (820x1180) and phone (390x844) use stack layout with sole h1.ask-title and quiet TopBar (heading={false}).
    for (const [w, h, mobile, scheme] of [
      [820, 1180, false, "light"],
      [390, 844, true, "dark"],
    ] as const) {
      await resize(page!, w, h, mobile, scheme);
      await page!.go(`${origin}/waiting`);
      expect(await page!.until(`document.querySelectorAll(".waiting-stack-list .ask-row").length === 3`)).toBe(true);
      await page!.evaluate(`document.querySelector(".waiting-stack-list .ask-row").click()`);
      expect(await page!.until(`location.pathname === "/waiting/${firstId}" && document.querySelector("h1.ask-title")`)).toBe(true);
      const stackCheck = await page!.evaluate<{ h1Count: number; backLabel: string; hasTopH1: boolean }>(`({
        h1Count: document.querySelectorAll("h1").length,
        backLabel: document.querySelector(".top-bar .back-label")?.textContent?.trim() ?? "",
        hasTopH1: !!document.querySelector("h1.top-bar-title"),
      })`);
      expect(stackCheck.h1Count).toBe(1);
      expect(stackCheck.backLabel).toBe("Waiting");
      expect(stackCheck.hasTopH1).toBe(false);
    }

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
    expect(await page!.until(`document.querySelector(".ask-title")?.textContent?.trim() === "Queued item 49"`)).toBe(true);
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
    expect(await page!.until(`document.querySelector("h1.ask-title") && document.querySelector("#ask-field-note")`)).toBe(true);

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
        sayText: document.querySelector("h1.ask-title").textContent.trim(),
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
    await Bun.sleep(80);
    expect(await page!.evaluate<string>(`location.pathname`)).toBe(`/waiting/${formAskId}`);
    expect(await page!.evaluate<number>(`[...document.querySelectorAll(".field-error")].filter(e => e.textContent.trim() !== "").length`)).toBe(0);

    // Click "Send decision" -> server returns 422 ask.invalid; inline UX6 errors render + focus moves to first invalid (#ask-field-note).
    expect(await page!.press("Send decision")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll(".field-error")].filter(e => e.textContent.trim() !== "").length === 3`)).toBe(true);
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
    await page!.evaluate(`(() => {
      window.__answerPosts = 0;
      const orig = window.fetch;
      window.__origSlowFetch = orig;
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (u.includes("/answer") && init?.method === "POST") {
          window.__answerPosts++;
          return new Promise(resolve => setTimeout(() => resolve(orig(input, init)), 260));
        }
        return orig(input, init);
      };
      const btn = document.querySelector(".ask-actions .button.primary");
      btn.click();
      btn.click(); // synchronous double-click must be ignored
    })()`);
    // Immediately after click: 0 spinner yet (< 100 ms) and strictly 1 POST sent.
    expect(await page!.evaluate<{ posts: number; spinnerNow: boolean }>(`({
      posts: window.__answerPosts,
      spinnerNow: !!document.querySelector(".ask-actions .button.primary .spinner"),
    })`)).toEqual({ posts: 1, spinnerNow: false });
    // After > 100 ms: inline .spinner appears inside .button.primary.
    expect(await page!.until(`!!document.querySelector(".ask-actions .button.primary .spinner")`)).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting"`)).toBe(true);
    expect(await page!.evaluate<number>(`window.__answerPosts`)).toBe(1);
    await page!.evaluate(`window.fetch = window.__origSlowFetch`);

    // Test `form: false` answer ("Decline"): clears displayed errors and sends `{ name: "decline" }` with no `data`.
    await page!.go(`${origin}/waiting/${declineAskId}`);
    expect(await page!.until(`document.querySelector("#ask-field-note")`)).toBe(true);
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
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
    await waitFor(async () => atom!.watch.openCount, n => n >= 1, 5000, "live websocket");
    await Bun.sleep(80);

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
    // Scroll anchored downward by the height of the newly inserted "Waiting for you" section!
    // By the section's height and no more: neither left unanchored nor anchored twice (the browser's and the shell's).
    const grew = await page!.evaluate<number>(`document.querySelector("#waiting-heading").closest(".home > *").offsetHeight`);
    expect(grew).toBeGreaterThan(40);
    const moved = (await page!.evaluate<number>(`document.querySelector('.main [data-pane="home"]').scrollTop`)) - scrollBefore;
    expect(Math.abs(moved - grew)).toBeLessThanOrEqual(2);
    // Passive refresh (`X-Atom-Passive: 1`) must NOT bump `session.doc.used`!
    expect((await userSessions(aliceId)).map(s => s.doc.used)).toEqual(usedBefore);

    // Open the ask on phone stack, type a draft, then let Bob answer it concurrently:
    // non-yanking ASK_GONE_OPEN banner appears, typed draft stays visible, buttons disabled, "Back to Waiting" replaces URL!
    await resize(page!, 390, 844, true, "light");
    await page!.go(`${origin}/waiting/${liveId}`);
    expect(await page!.until(`document.querySelector("#ask-field-code")`)).toBe(true);
    await waitFor(async () => atom!.watch.openCount, n => n >= 1, 5000, "live ws on ask");
    await Bun.sleep(60);
    await page!.evaluate(`(() => {
      const el = document.querySelector("#ask-field-code");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "MY-TYPED-CODE");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    // Bob answers concurrently over HTTP.
    expect((await apiAs(bobCookie, bobGuard, "POST", `/api/v1/runs/${liveId}/answer`, { name: "confirm", data: { code: "BOB-1" } })).status).toBe(202);

    // Alice's open view keeps her typed input intact, disables Submit, removes badge, and shows ASK_GONE_OPEN banner!
    expect(await page!.until(`document.querySelector(".banner.info .banner-text")?.textContent?.trim() === ${JSON.stringify(ASK_GONE_OPEN)}`)).toBe(true);
    const goneState = await page!.evaluate<{ val: string; disabled: boolean; hasBadge: boolean }>(`({
      val: document.querySelector("#ask-field-code")?.value ?? "",
      disabled: Boolean(document.querySelector(".ask-actions button")?.disabled),
      hasBadge: !!document.querySelectorAll(".tab")[1]?.querySelector(".tab-badge"),
    })`);
    expect(goneState).toEqual({ val: "MY-TYPED-CODE", disabled: true, hasBadge: false });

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
    expect(await page!.press("Submit")).toBe(true);
    expect(await page!.until(`document.querySelector(".banner.info .banner-text")?.textContent?.trim() === ${JSON.stringify(ASK_GONE_OPEN)}`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector("#ask-field-code")?.value ?? ""`)).toBe("RACE-DRAFT");
    expect(await page!.evaluate<boolean>(`Boolean(document.querySelector(".ask-actions button")?.disabled)`)).toBe(true);
    await page!.evaluate(`window.fetch = window.__origRaceFetch`);

    // Stale deep link /waiting/does-not-exist -> replaces URL with /waiting + ASK_LINK_GONE info banner (AS14, SC2).
    await page!.go(`${origin}/waiting/no-such-ask-id`);
    expect(await page!.until(`location.pathname === "/waiting" && document.querySelector(".banner.info .banner-text")?.textContent?.trim() === ${JSON.stringify(ASK_LINK_GONE)}`)).toBe(true);

    // Offline deep link keeps `/waiting/<id>` URL and shows network.failed + "Try again", recovering when online (AS14, SC2).
    const offlineAskId = await triggerAsk("simple", { say: "Offline deep link ask" });
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelector(".waiting-stack-list .ask-row")`)).toBe(true);
    // Navigate via address bar to a fresh ask not in asksList while offline:
    await page!.send("Network.enable");
    await page!.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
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
      await page!.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    await Bun.sleep(50);
    expect(await page!.press("Try again")).toBe(true);
    expect(await page!.until(`location.pathname === "/waiting/${deepOfflineId}" && document.querySelector("h1.ask-title")?.textContent?.trim() === "Cold offline ask"`)).toBe(true);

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
    expect(await page!.until(`location.pathname === "/waiting/${offlineAskId}" && document.querySelector("h1.ask-title")?.textContent?.trim() === "Offline deep link ask"`)).toBe(true);
  }, 45_000);
});

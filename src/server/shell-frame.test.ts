// UX20 to UX22 (the-shell-for-people.md): the frame on a wide screen: it fits the window and each
// pane scrolls on its own; the side bar can be made a rail; the way along is read from the
// leading edge. In a Chrome with no window: in CI the browser must be there; elsewhere, without
// one, the test is skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { chromeOf, openChrome, type Page } from "./testing/chrome";

const chrome = chromeOf();
if (chrome === null && process.env.CI) throw new Error("UX20: CI has no Chrome to check the frame with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own frame password" };
const OTHER = { name: "other@atom.test", password: "another person's own frame password" };

/** A flow whose one leg waits for the administrator: Waiting's count (AS11) on the rail. */
const FLOW_ENGINE = `export default class Engine {
  constructor(context) { this.context = context; }
  flow() {
    return { run: async () => this.context.wait({ ask: { of: "approver", say: "Approve the frame?", answers: [{ name: "yes", label: "Yes" }] } }) };
  }
}\n`;

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
let cookie = "";
let guard = "";
const ids: Record<string, Id> = {};

async function asAdmin(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const raw = body instanceof Uint8Array;
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, origin, cookie };
  if (method !== "GET") headers["x-atom-guard"] = guard;
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom!.port}${path}`, { method, headers, body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

async function made(parent: Id, doc: Record<string, unknown>): Promise<Id> {
  const answer = await asAdmin("POST", "/api/v1/atoms", { parent_id: parent, doc });
  expect(answer.status).toBe(201);
  return answer.body.id as Id;
}

async function size(width: number, height: number, mobile = false, scheme: "light" | "dark" = "light"): Promise<void> {
  await page!.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
}

/** The platform the browser says it is on: SC6 and UX21 tell Apple's systems from the others by it. */
async function platform(name: "MacIntel" | "Linux x86_64"): Promise<void> {
  const agent = await page!.evaluate<string>("navigator.userAgent");
  await page!.send("Emulation.setUserAgentOverride", { userAgent: agent, platform: name });
}

async function signIn(who: { name: string; password: string }): Promise<void> {
  await page!.go(`${origin}/`);
  expect(await page!.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
  if (await page!.evaluate<boolean>(`!!document.querySelector(".home-title")`)) await signOut();
  await page!.evaluate(`(() => {
    const inputs = [...document.querySelectorAll(".sign-in input")];
    const set = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set(inputs[0], ${JSON.stringify(who.name)});
    set(inputs[1], ${JSON.stringify(who.password)});
  })()`);
  expect(await page!.press("Sign in")).toBe(true);
  expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
}

async function signOut(): Promise<void> {
  await page!.go(`${origin}/you`);
  expect(await page!.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Sign out")`)).toBe(true);
  await page!.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Sign out").click()`);
  expect(await page!.until(`document.querySelector(".sign-in")`)).toBe(true);
}

/** Forgets the side bar's choice, so that the width alone says whole or rail. */
const forgetChoice = () => page!.evaluate(`localStorage.removeItem("atom.side-bar")`);

/** A key pressed and let go, with its modifiers (1 Alt, 2 Ctrl, 4 Meta, 8 Shift). */
async function key(name: string, code: string, keyCode: number, modifiers = 0): Promise<void> {
  await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code, windowsVirtualKeyCode: keyCode, modifiers });
  await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: keyCode, modifiers });
}

/** The box of the first element `selector` finds: where it is drawn. */
const box = (selector: string) => page!.evaluate<{ top: number; left: number; right: number; bottom: number; width: number; height: number } | null>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, left: b.left, right: b.right, bottom: b.bottom, width: b.width, height: b.height }; })()`);

/** The pane of this name (`Pane`'s `id`) as a selector. */
const pane = (id: string) => `.main [data-pane="${id}"]`;

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0" }), log, { watch: { batchMs: 30, lookMs: 200 } });
  origin = `http://localhost:${atom.port}`;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
  const setup = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, { method: "POST", headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" }, body: JSON.stringify({ code, name: ADMIN.name, password: ADMIN.password }) });
  expect(setup.status).toBe(201);
  cookie = setup.headers.getSetCookie().map(line => line.split(";")[0]!).join("; ");
  guard = ((await setup.json()) as { guard: string }).guard;
  const kernel = atom.kernel;
  const users = kernel.byUrn("users")!.id;
  ids.admin = kernel.children(users, { limit: 100 }).atoms.find(user => user.name === ADMIN.name)!.id;
  ids.other = await made(users, { name: OTHER.name, type: "atom.user" });
  expect((await asAdmin("PUT", `/api/v1/users/${ids.other}/password`, { password: OTHER.password, current: ADMIN.password })).status).toBe(200);

  // My Atoms: a folder of a hundred documents, a document with many fields, and a long way of long names.
  const mine = kernel.child(kernel.byUrn("userdirs")!.id, ids.admin)!.id;
  ids.many = kernel.create({ parent_id: mine, doc: { name: "Many", type: "atom.folder" } }).id;
  for (let i = 0; i < 100; i++) kernel.create({ parent_id: ids.many, doc: { name: `Note ${String(i).padStart(3, "0")}`, type: "atom" } });
  const fields: Record<string, string> = {};
  for (let i = 0; i < 60; i++) fields[`field_${String(i).padStart(2, "0")}`] = `value ${i}`;
  ids.long = kernel.create({ parent_id: mine, doc: { name: "Long document", type: "atom", ...fields } }).id;
  let parent = mine;
  for (let i = 0; i < 8; i++) parent = kernel.create({ parent_id: parent, doc: { name: `A folder with a rather long name, step ${i + 1}`, type: "atom.folder" } }).id;
  ids.deep = parent;

  // A flow that asks the administrator, and a site that serves it: Sites' hosts and Waiting's count.
  const sent = archive([
    { path: "package/package.json", content: JSON.stringify({ name: "@frame/ask", version: "1.0.0" }) },
    { path: "package/dist/host/esm/index.js", content: FLOW_ENGINE },
  ]);
  expect((await asAdmin("PUT", `/api/v1/registry/@frame/ask/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  expect((await asAdmin("PUT", "/api/v1/registry/@frame/ask/1.0.0", { kind: "fnet.flow", files: { build: sent.digest } })).status).toBe(201);
  expect((await asAdmin("PUT", "/api/v1/registry/@frame/ask/1.0.0/runs", { runs: true, file: "package/dist/host/esm/index.js", flows: ["ask"], roles: { approver: [`user:${ids.admin}`] }, current: ADMIN.password })).status).toBe(200);
  const gateway = (await asAdmin("GET", "/api/v1/urn/gateway")).body.id as Id;
  ids.host = await made(gateway, { name: "frame.localhost", type: "gateway.host" });
  for (let i = 0; i < 30; i++) await made(ids.host, { name: `page-${i}`, type: "gateway.address", serves: { flow: { of: "@frame/ask", version: "^1.0.0", flow: "ask" } } });
  const asked = await fetch(`http://127.0.0.1:${atom.port}/page-0`, { method: "POST", headers: { host: `frame.localhost:${atom.port}`, "content-type": "application/json" }, body: "{}" });
  expect(asked.status).toBe(202);

  page = await openChrome(chrome);
  // A hint is shown on focus: the page is the one with the focus, as a window in front is.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await size(1280, 800);
  await signIn(ADMIN);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("the frame on a wide screen", () => {
  test("UX20 the frame fits the window: a long column scrolls alone, the side bar and the top bar stay, the page does not scroll", async () => {
    await forgetChoice();
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${pane(`column:${ids.many}`)} .row').length === 100`)).toBe(true);
    const before = { side: await box(".side-bar"), bar: await box(".main .top-bar"), first: await page!.evaluate<number>(`document.querySelector('${pane("column:top")}').scrollTop`) };
    await page!.evaluate(`(() => { const p = document.querySelector('${pane(`column:${ids.many}`)}'); p.scrollTop = p.scrollHeight; })()`);
    expect(await page!.until(`document.querySelector('${pane(`column:${ids.many}`)}').scrollTop > 1000`)).toBe(true);
    expect(await box(".side-bar")).toEqual(before.side);
    expect(await box(".main .top-bar")).toEqual(before.bar);
    expect(await page!.evaluate<number>(`document.querySelector('${pane("column:top")}').scrollTop`)).toBe(before.first);
    expect(await page!.evaluate(`({ y: window.scrollY, tall: document.scrollingElement.scrollHeight <= innerHeight })`)).toEqual({ y: 0, tall: true });
    // Its last row is in view, the window's height holding the frame.
    const last = await box(`${pane(`column:${ids.many}`)} .row:last-of-type`);
    expect(last!.bottom).toBeLessThanOrEqual(800);
    // A pane bounces alone; a column keeps a gutter for its scroll bar.
    expect(await page!.evaluate(`(() => { const s = getComputedStyle(document.querySelector('${pane(`column:${ids.many}`)}')); return [s.overflowY, s.overscrollBehaviorY, s.scrollbarGutter]; })()`)).toEqual(["auto", "contain", "stable"]);
  }, 30_000);

  test("UX20 a focused row's column does not move while another column scrolls; back to a scrolled column, its place is kept (UX5)", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${pane(`column:${ids.many}`)} .row').length === 100`)).toBe(true);
    await page!.evaluate(`document.querySelector('${pane(`column:${ids.many}`)} .row').focus()`);
    const focused = await box(`${pane(`column:${ids.many}`)} .row`);
    const mine = await page!.evaluate<string>(`[...document.querySelectorAll('.main [data-pane^="column:"]')].map(p => p.dataset.pane).find(n => n !== "column:top" && n !== "column:${ids.many}")`);
    await page!.evaluate(`document.querySelector('${pane(mine)}').scrollTop = 30`);
    expect(await box(`${pane(`column:${ids.many}`)} .row`)).toEqual(focused);
    // Scrolled, left for another place, and come back to by the browser's back: the column where it was.
    await page!.evaluate(`document.querySelector('${pane(`column:${ids.many}`)}').scrollTop = 900`);
    expect(await page!.until(`document.querySelector('${pane(`column:${ids.many}`)}').scrollTop === 900`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent.includes("Sites")).click()`);
    expect(await page!.until(`location.pathname === "/sites"`)).toBe(true);
    await page!.evaluate("history.back()");
    expect(await page!.until(`document.querySelector('${pane(`column:${ids.many}`)}') && document.querySelector('${pane(`column:${ids.many}`)}').scrollTop === 900`)).toBe(true);
  }, 30_000);

  test("UX20 the inspector scrolls on its own, its name staying at the top of its pane", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.long}`);
    expect(await page!.until(`document.querySelector('.inspector-pane .inspector-name')`)).toBe(true);
    const top = (await box(".inspector-pane"))!.top;
    await page!.evaluate(`(() => { const p = document.querySelector(".inspector-pane"); p.scrollTop = p.scrollHeight; })()`);
    expect(await page!.until(`document.querySelector(".inspector-pane").scrollTop > 200`)).toBe(true);
    const name = (await box(".inspector-pane .inspector-name"))!;
    expect(name.top).toBeGreaterThanOrEqual(top);
    expect(name.bottom).toBeLessThan(top + 120);
    expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
  }, 30_000);

  test("UX20 Home is one pane, its large title with it, with no top bar; the side bar still", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector('${pane("home")} .home-title')`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".main .top-bar")`)).toBe(false);
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('${pane("home")}')).overflowY`)).toBe("auto");
    await page!.evaluate(`document.querySelector('${pane("home")}').append(Object.assign(document.createElement("div"), { style: "height: 3000px" }))`);
    const side = await box(".side-bar");
    await page!.evaluate(`document.querySelector('${pane("home")}').scrollTop = 400`);
    expect(await page!.until(`document.querySelector(".home-title").getBoundingClientRect().top < 0`)).toBe(true);
    expect(await box(".side-bar")).toEqual(side);
    expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
  }, 30_000);

  test("UX20 Sites: one pane under its top bar at 820 by 1,180; at 1,280 its hosts and a host's addresses each on their own", async () => {
    await forgetChoice();
    await size(820, 1180);
    await page!.go(`${origin}/sites/${ids.host}`);
    expect(await page!.until(`document.querySelector('${pane(`sites:${ids.host}`)} .row, ${pane(`sites:${ids.host}`)} a')`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".sites-columns")`)).toBe(false);
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('${pane(`sites:${ids.host}`)}')).overflowY`)).toBe("auto");
    await size(1280, 800);
    expect(await page!.until(`document.querySelector('${pane("sites:hosts")}') && document.querySelector('${pane("sites:addresses")}')`)).toBe(true);
    const hosts = await box(pane("sites:hosts"));
    await page!.evaluate(`(() => { const p = document.querySelector('${pane("sites:addresses")}'); p.append(Object.assign(document.createElement("div"), { style: "height: 3000px" })); p.scrollTop = 600; })()`);
    expect(await page!.until(`document.querySelector('${pane("sites:addresses")}').scrollTop === 600`)).toBe(true);
    expect(await box(pane("sites:hosts"))).toEqual(hosts);
    expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
  }, 30_000);

  test("UX20 with the title focused, Page Down scrolls the view's main pane; each pane that scrolls is reached by Tab", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${pane(`column:${ids.many}`)} .row').length === 100`)).toBe(true);
    await page!.evaluate(`document.querySelector('${pane(`column:${ids.many}`)}').scrollTop = 0; document.querySelector(".main .top-bar-title").focus()`);
    await key("PageDown", "PageDown", 34);
    expect(await page!.until(`document.querySelector('${pane(`column:${ids.many}`)}').scrollTop > 300`)).toBe(true);
    await key("Home", "Home", 36);
    expect(await page!.until(`document.querySelector('${pane(`column:${ids.many}`)}').scrollTop === 0`)).toBe(true);
    // Each pane holds something the focus takes, or takes it itself, named as its region.
    const panes = await page!.evaluate<{ name: string; reached: boolean; named: boolean }[]>(`[...document.querySelectorAll(".main [data-pane]")].map(p => ({ name: p.dataset.pane, reached: p.tabIndex === 0 || !!p.querySelector("a[href], button:not([disabled]), input, select, textarea, [tabindex='0']"), named: !!p.getAttribute("aria-label") }))`);
    expect(panes.length).toBeGreaterThan(2);
    for (const one of panes) expect(one).toEqual({ name: one.name, reached: true, named: true });
    // An empty inspector (none chosen) is itself in the order of Tab.
    await page!.go(`${origin}/atoms`);
    expect(await page!.until(`document.querySelector('${pane("inspector")}')`)).toBe(true);
    expect(await page!.until(`document.querySelector('${pane("inspector")}').tabIndex === 0`)).toBe(true);
  }, 30_000);

  test("UX20 narrower, or too short, the tab bar and the page's scroll; a window too short for the side bar's places keeps its foot", async () => {
    await size(844, 390, true);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".tab-bar") && document.querySelectorAll(".atoms-stack .row").length === 100`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar")`)).toBe(false);
    await page!.evaluate("window.scrollTo(0, 600)");
    expect(await page!.until("window.scrollY === 600")).toBe(true);
    // The side bar's places scroll on their own, its head and its foot staying.
    await size(1280, 520);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".side-bar")`)).toBe(true);
    await page!.evaluate(`document.documentElement.style.fontSize = "250%"`);
    expect(await page!.until(`document.querySelector(".side-body").scrollHeight > document.querySelector(".side-body").clientHeight`)).toBe(true);
    const foot = (await box(".side-foot"))!;
    expect(foot.bottom).toBeLessThanOrEqual(520);
    expect((await box(".side-head"))!.top).toBe(0);
    await page!.evaluate(`document.documentElement.style.fontSize = ""`);
  }, 30_000);

  test("UX21 the side bar becomes a rail by its button, which stays where it was and keeps the focus, its name now the other", async () => {
    await forgetChoice();
    await platform("MacIntel");
    await size(1280, 800);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".side-toggle")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".side-toggle").getAttribute("aria-label")`)).toBe("Hide side bar");
    expect(await page!.evaluate<string>(`document.querySelector(".side-toggle").getAttribute("aria-keyshortcuts")`)).toBe("Control+Meta+S");
    const where = await box(".side-toggle");
    await page!.evaluate(`document.querySelector(".side-toggle").focus(); document.querySelector(".side-toggle").click()`);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.activeElement.getAttribute("aria-label")`)).toBe("Show side bar");
    expect(await box(".side-toggle")).toEqual(where);
    await Bun.sleep(400);
    expect(await box(".side-toggle")).toEqual(where);
    // The rail: the controls 44 by 44 and named; Waiting's count on its sign; the rail as wide as --rail-width.
    expect((await box(".side-bar"))!.width).toBeCloseTo(44 + 2 * 12, 0);
    const controls = await page!.evaluate<{ name: string; width: number; height: number }[]>(`[...document.querySelectorAll(".side-bar.rail button")].filter(b => !b.closest("[inert]")).map(b => ({ name: b.getAttribute("aria-label") || b.textContent.trim(), width: b.getBoundingClientRect().width, height: b.getBoundingClientRect().height }))`);
    expect(controls.map(c => c.name)).toEqual(["Show side bar", "Search", "Home", "Waiting, 1", "Atoms", "Sites", `You, ${ADMIN.name}`]);
    for (const control of controls) {
      expect(control.width).toBeGreaterThanOrEqual(44);
      expect(control.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page!.evaluate<string>(`document.querySelector(".side-bar.rail .side-badge").textContent.trim()`)).toBe("1");
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".side-bar.rail .side-badge")).position`)).toBe("absolute");
    // Pressed again, whole again, the focus still on the button.
    await page!.evaluate(`document.activeElement.click()`);
    expect(await page!.until(`!document.querySelector(".side-bar.rail")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.activeElement.getAttribute("aria-label")`)).toBe("Hide side bar");
    expect(await box(".side-toggle")).toEqual(where);
  }, 30_000);

  test("UX21 the rail's controls show their names in a hint on hover and on focus; the rail never opens by hovering", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/`);
    await page!.evaluate(`localStorage.setItem("atom.side-bar", "rail")`);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent.includes("Atoms")).focus()`);
    expect(await page!.until(`document.querySelector(".hint") && document.querySelector(".hint").textContent === "Atoms"`)).toBe(true);
    const hint = (await box(".hint"))!;
    expect(hint.left).toBeGreaterThanOrEqual((await box(".side-bar"))!.right);
    await page!.evaluate("document.activeElement.blur()");
    expect(await page!.until(`!document.querySelector(".hint")`)).toBe(true);
    const sites = (await page!.evaluate<{ x: number; y: number }>(`(() => { const b = [...document.querySelectorAll(".side-place")].find(b => b.textContent.includes("Sites")).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`))!;
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sites.x, y: sites.y });
    expect(await page!.until(`document.querySelector(".hint") && document.querySelector(".hint").textContent === "Sites"`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar.rail")`)).toBe(true);
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 });
    expect(await page!.until(`!document.querySelector(".hint")`)).toBe(true);
    // The rail's Search sign opens ⌘K (SC6); its avatar opens You (SC1).
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-you").click()`);
    expect(await page!.until(`location.pathname === "/you" && document.querySelector(".you")`)).toBe(true);
  }, 30_000);

  test("UX21 ⌃⌘S where the platform is Apple's, nothing on another, nothing while a sheet is open; the view takes the room in --quick", async () => {
    await forgetChoice();
    await size(1280, 800);
    await platform("MacIntel");
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".side-bar") && !document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    // While ⌘K is open, the key does nothing.
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    await Bun.sleep(100);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    expect(await page!.until(`!document.querySelector(".side-bar.rail")`)).toBe(true);
    // On another platform Ctrl+Meta+S does nothing.
    await platform("Linux x86_64");
    await page!.reload();
    expect(await page!.until(`document.querySelector(".side-bar")`)).toBe(true);
    expect(await page!.evaluate<string | null>(`document.querySelector(".side-toggle").getAttribute("aria-keyshortcuts")`)).toBe(null);
    await key("s", "KeyS", 83, 2 | 4);
    await Bun.sleep(100);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar.rail")`)).toBe(false);
    // The view takes the room it left in the time of --quick; at once where less motion is asked.
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".shell.wide")).transitionDuration`)).toBe("0.16s");
    await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    expect(await page!.until(`getComputedStyle(document.querySelector(".shell.wide")).transitionDuration === "0s"`)).toBe(true);
    await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    await platform("MacIntel");
  }, 30_000);

  test("UX21 the choice is this browser's: kept after a reload, read before the first drawing, in no cookie, kept after signing out and in as another", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/`);
    await page!.evaluate(`localStorage.setItem("atom.side-bar", "rail")`);
    // Before the page's own script: what the shell draws first is noted.
    const { identifier } = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__whole = false; new MutationObserver(() => { if (document.querySelector(".side-bar:not(.rail)")) window.__whole = true; }).observe(document, { subtree: true, childList: true, attributes: true });`,
    });
    await page!.reload();
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    expect(await page!.evaluate<boolean>("window.__whole")).toBe(false);
    await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    expect(await page!.evaluate<boolean>(`document.cookie.includes("side")`)).toBe(false);
    await signIn(OTHER);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await signIn(ADMIN);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    // A choice made holds at every width; with none, a rail below 1,000 pixels and whole from 1,000.
    await size(900, 800);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await forgetChoice();
    await page!.reload();
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await size(1100, 800);
    expect(await page!.until(`document.querySelector(".side-bar") && !document.querySelector(".side-bar.rail")`)).toBe(true);
    // None with the tab bar.
    await size(600, 800, true);
    expect(await page!.until(`document.querySelector(".tab-bar") && !document.querySelector(".side-bar")`)).toBe(true);
  }, 60_000);

  test("UX1, UX21 Atoms is in columns by its pane's width: the rail gives the room for them", async () => {
    await forgetChoice();
    await size(1180, 820);
    await page!.go(`${origin}/atoms/${ids.many}`);
    // With no choice made, the whole side bar at 1,180: Atoms a stack beside it.
    expect(await page!.until(`document.querySelector(".atoms-stack") && document.querySelector(".side-bar:not(.rail)")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-toggle").click()`);
    expect(await page!.until(`document.querySelector(".atoms-columns") && document.querySelector(".side-bar.rail")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-toggle").click()`);
    expect(await page!.until(`document.querySelector(".atoms-stack")`)).toBe(true);
    await forgetChoice();
  }, 30_000);

  test("UX22 the way is read from the leading edge, for Atoms and Sites; a long way cut at its beginning; a stack's title in the middle", async () => {
    await forgetChoice();
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".main .top-bar.lead .crumbs .crumb")`)).toBe(true);
    const panes = (await box(".atoms-columns"))!;
    const first = (await box(".main .crumbs .crumb"))!;
    expect(first.left - panes.left).toBeGreaterThanOrEqual(0);
    expect(first.left - panes.left).toBeLessThanOrEqual(8);
    expect(await page!.evaluate<boolean>(`document.querySelector(".main .crumbs").classList.contains("cut")`)).toBe(false);
    // Sites with a host open: the same Crumbs, from the same edge.
    await page!.go(`${origin}/sites/${ids.host}`);
    expect(await page!.until(`document.querySelector(".main .top-bar.lead .crumbs .crumb") && document.querySelector(".sites-columns")`)).toBe(true);
    const sites = (await box(".sites-columns"))!;
    const crumb = (await box(".main .crumbs .crumb"))!;
    expect(crumb.left - sites.left).toBeGreaterThanOrEqual(0);
    expect(crumb.left - sites.left).toBeLessThanOrEqual(8);
    expect(await page!.evaluate<string>(`document.querySelector(".main .crumbs [aria-current='location']").textContent.trim()`)).toBe("frame.localhost");
    // A long way keeps its end and cuts its beginning.
    await page!.go(`${origin}/atoms/${ids.deep}`);
    expect(await page!.until(`document.querySelector(".main .crumbs.cut")`)).toBe(true);
    const bar = (await box(".main .top-bar .crumbs"))!;
    const end = (await box(".main .crumbs [aria-current='location']"))!;
    expect(end.right).toBeLessThanOrEqual(bar.right + 0.5);
    expect(await page!.evaluate<boolean>(`document.querySelector(".main .crumbs .crumb").inert`)).toBe(true);
    // A stack's title stays in the middle of its top bar.
    await size(820, 1180);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".atoms-stack") && document.querySelector(".main .top-bar-title")`)).toBe(true);
    const top = (await box(".main .top-bar"))!;
    const title = (await box(".main .top-bar-title"))!;
    expect(Math.abs(title.left + title.width / 2 - (top.left + top.width / 2))).toBeLessThan(2);
  }, 30_000);
});

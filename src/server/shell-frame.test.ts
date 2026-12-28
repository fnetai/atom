// UX20 to UX22 (the-shell-frame.md): the frame on a wide screen: it fits the window and each
// pane scrolls on its own; the side bar can be made a rail; the way along is read from the
// leading edge. In a Chrome with no window: in CI the browser must be there; elsewhere, without
// one, the test is skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, holdTimers, nextFrames, openChrome, pressMouse, requireChromeInCi, resize, shellReady, showPasswordSignIn, signOut as chromeSignOut, untilLaidOut, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX20: CI has no Chrome to check the frame with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own frame password" };
const OTHER = { name: "someone.with.a.rather.long.name@atom.test", password: "another person's own frame password" };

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

/**
 * The window's size, a phone's (`touch`: its finger, no hover) or a desk's (a mouse), light; less
 * motion asked unless `motion` says otherwise, so that what is measured is never in the middle of
 * the side bar's move (UX21). Waits until the page has that size.
 */
async function size(width: number, height: number, { touch = false, motion = "reduce" }: { touch?: boolean; motion?: "reduce" | "no-preference" } = {}): Promise<void> {
  await page!.send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
  await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }, { name: "prefers-reduced-motion", value: motion }] });
  await resize(
    page!,
    { width, height, mobile: touch },
    shellReady(height),
  );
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
  await showPasswordSignIn(page!);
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
  expect(await chromeSignOut(page!)).toBe(true);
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
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" }), log, { watch: { batchMs: 30, lookMs: 200 } });
  origin = `http://localhost:${atom.port}`;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
  const setup = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, { method: "POST", headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" }, body: JSON.stringify({ code, name: ADMIN.name, password: ADMIN.password }) });
  expect(setup.status).toBe(201);
  cookie = setup.headers.getSetCookie().map(line => line.split(";")[0]!).join("; ");
  guard = ((await setup.json()) as { guard: string }).guard;
  const kernel = atom.kernel;
  const users = (await kernel.byUrn("users"))!.id;
  ids.admin = (await kernel.children(users, { limit: 100 })).atoms.find(user => user.name === ADMIN.name)!.id;
  // FL2: show system roots and Columns view so column:top (first level) is present beside My Atoms for frame & roving-arrow checks.
  expect((await asAdmin("PUT", "/api/v1/me/prefs", { show_system_atoms: true, atoms_view: "columns" })).status).toBe(200);
  ids.other = await made(users, { name: OTHER.name, type: "atom.user" });
  expect((await asAdmin("PUT", `/api/v1/users/${ids.other}/password`, { password: OTHER.password, current: ADMIN.password })).status).toBe(200);

  // My Atoms: a folder of a hundred documents, a document with many fields, and a long way of long names.
  const mine = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids.admin))!.id;
  ids.many = (await kernel.create({ parent_id: mine, doc: { name: "Many", type: "atom.folder" } })).id;
  for (let i = 0; i < 100; i++) await kernel.create({ parent_id: ids.many, doc: { name: `Note ${String(i).padStart(3, "0")}`, type: "atom" } });
  const fields: Record<string, string> = {};
  for (let i = 0; i < 60; i++) fields[`field_${String(i).padStart(2, "0")}`] = `value ${i}`;
  ids.long = (await kernel.create({ parent_id: mine, doc: { name: "Long document", type: "atom", ...fields } })).id;
  let parent = mine;
  for (let i = 0; i < 8; i++) parent = (await kernel.create({ parent_id: parent, doc: { name: `A folder with a rather long name, step ${i + 1}`, type: "atom.folder" } })).id;
  ids.deep = parent;
  ids.deepDoc = (await kernel.create({ parent_id: parent, doc: { name: "A document at the end of the way", type: "atom" } })).id;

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
  ids.run = ((await asked.json()) as { run: { id: Id } }).run.id;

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
  const many = () => pane(`column:${ids.many}`);
  const scrollTop = (selector: string) => page!.evaluate<number>(`document.querySelector(${JSON.stringify(selector)}).scrollTop`);

  test("UX20 the frame fits the window: a long column scrolls alone, the side bar and the top bar stay, the page does not scroll", async () => {
    await forgetChoice();
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
    const before = { side: await box(".side-bar"), bar: await box(".main .top-bar"), first: await scrollTop(pane("column:top")) };
    await page!.evaluate(`(() => { const p = document.querySelector('${many()}'); p.scrollTop = p.scrollHeight; })()`);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop > 1000 && [...document.querySelectorAll('${many()} .col-row-name')].some(e => e.textContent.trim() === "Note 099")`)).toBe(true);
    expect(await box(".side-bar")).toEqual(before.side);
    expect(await box(".main .top-bar")).toEqual(before.bar);
    expect(await scrollTop(pane("column:top"))).toBe(before.first);
    expect(await page!.evaluate(`({ y: window.scrollY, tall: document.scrollingElement.scrollHeight <= innerHeight })`)).toEqual({ y: 0, tall: true });
    expect(await page!.evaluate<number>(`[...document.querySelectorAll('${many()} .col-row')].at(-1).getBoundingClientRect().bottom`)).toBeLessThanOrEqual(800);
    expect(await page!.evaluate(`(() => { const s = getComputedStyle(document.querySelector('${many()}')); return [s.overflowY, s.overscrollBehaviorY, s.scrollbarGutter]; })()`)).toEqual(["auto", "contain", "stable"]);
  }, 30_000);

  test("UX1, UX20 Columns hugs its columns on the pane surface with no dead strip; the inspector starts right after the last column and can be toggled with ⓘ", async () => {
    await size(1280, 800);
    const seen = () => page!.evaluate<{ pane: string; columns: string; lastLine: string; lastRight: number; stripRight: number; inspectorLeft: number; inspectorRight: number; inspectorWidth: number; mainRight: number }>(`(() => {
      const columns = document.querySelector(".columns");
      const all = columns.querySelectorAll(":scope > [data-pane]");
      const last = all[all.length - 1];
      const probe = document.createElement("div");
      probe.style.background = "var(--pane)";
      document.body.append(probe);
      const paneBg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const inspector = document.querySelector(".inspector-pane").getBoundingClientRect();
      return { pane: paneBg, columns: getComputedStyle(columns).backgroundColor, lastLine: getComputedStyle(last).borderRightWidth, lastRight: last.getBoundingClientRect().right, stripRight: columns.getBoundingClientRect().right, inspectorLeft: inspector.left, inspectorRight: inspector.right, inspectorWidth: inspector.width, mainRight: document.querySelector(".main").getBoundingClientRect().right };
    })()`);
    // The first level alone: `.columns` hugs its single column with no dead empty strip before the inspector.
    await page!.go(`${origin}/atoms`);
    expect(await page!.until(`document.querySelector('${pane("column:top")} .col-row')`)).toBe(true);
    expect(await untilLaidOut(page!, ".inspector-pane")).toBe(true);
    const first = await seen();
    expect(first.columns).toBe(first.pane);
    expect(first.lastLine).toBe("0px");
    expect(Math.abs(first.lastRight - first.stripRight)).toBeLessThanOrEqual(1);
    expect(Math.abs(first.stripRight - first.inspectorLeft)).toBeLessThanOrEqual(1);
    expect(first.inspectorRight).toBe(first.mainRight);
    // Deep columns: the strip caps at a whole number of columns, and the inspector takes what is left, at least its own width.
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
    const full = await seen();
    expect(full.lastLine).toBe("0px");
    expect(Math.abs(full.stripRight - full.inspectorLeft)).toBeLessThanOrEqual(1);
    expect(full.inspectorRight).toBe(full.mainRight);
    expect(full.inspectorWidth).toBeGreaterThanOrEqual(352);
  }, 30_000);

  test("UX20 a focused row's column does not move while another column scrolls; back to a scrolled column, its place is kept (UX5)", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
    await page!.evaluate(`document.querySelector('${many()} .col-row').focus()`);
    const focused = await box(`${many()} .col-row`);
    const mine = await page!.evaluate<string>(`[...document.querySelectorAll('.main [data-pane^="column:"]')].map(p => p.dataset.pane).find(n => n !== "column:top" && n !== "column:${ids.many}")`);
    await page!.evaluate(`document.querySelector('${pane(mine)}').scrollTop = 30`);
    expect(await box(`${many()} .col-row`)).toEqual(focused);
    await page!.evaluate(`document.querySelector('${many()}').scrollTop = 900`);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop === 900`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent.includes("Sites")).click()`);
    expect(await page!.until(`location.pathname === "/sites"`)).toBe(true);
    await page!.evaluate("history.back()");
    expect(await page!.until(`document.querySelector('${many()}') && document.querySelector('${many()}').scrollTop === 900`)).toBe(true);
  }, 30_000);

  test("UX20 the inspector scrolls on its own, its name staying at the top of its pane", async () => {
    await size(1280, 800);
    const mine = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, ids.admin!))!.id;
    await page!.go(`${origin}/atoms/${mine}`);
    expect(await page!.until(`[...document.querySelectorAll(".column .col-row-name")].some(e => e.textContent.trim() === "Long document")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".column .col-row")].find(r => r.textContent.trim().startsWith("Long document")).click()`);
    expect(await page!.until(`document.querySelector('.inspector-pane .inspector-name')?.textContent === "Long document" && document.querySelectorAll('.inspector-pane .fields.content .field-row').length >= 60`)).toBe(true);
    const top = (await box(".inspector-pane"))!.top;
    await page!.evaluate(`(() => { const p = document.querySelector(".inspector-pane"); p.scrollTop = p.scrollHeight; })()`);
    expect(await page!.until(`document.querySelector(".inspector-pane").scrollTop > 200`)).toBe(true);
    const name = (await box(".inspector-pane .inspector-name"))!;
    expect(name.top).toBeGreaterThanOrEqual(top);
    expect(name.bottom).toBeLessThanOrEqual(top + 130);
    expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
  }, 30_000);

  test("UX20 Home is one pane under its top bar; the side bar still; the keys scroll it with the focus on nothing", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".main .top-bar .home-title") && document.querySelector('${pane("home")}')`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".main .top-bar")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`Math.round(document.querySelector(".main .top-bar").getBoundingClientRect().height) === Math.round(document.querySelector(".side-head").getBoundingClientRect().height)`)).toBe(true);
    // With a top bar beside it, the side bar's head draws its hairline border.
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".side-head")).borderBottomColor`)).not.toBe("rgba(0, 0, 0, 0)");
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('${pane("home")}')).overflowY`)).toBe("auto");
    // The view's only pane keeps its gutter on the trailing edge too: Home begins where the other places do.
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('${pane("home")}')).scrollbarGutter`)).toBe("stable");
    await page!.evaluate(`document.querySelector('${pane("home")}').append(Object.assign(document.createElement("div"), { style: "height: 3000px; flex: none" }))`);
    const side = await box(".side-bar");
    const bar = await box(".main .top-bar");
    await page!.evaluate(`document.activeElement.blur()`);
    expect(await page!.evaluate<boolean>("document.activeElement === document.body")).toBe(true);
    await key("PageDown", "PageDown", 34);
    expect(await page!.until(`document.querySelector('${pane("home")}').scrollTop > 300`)).toBe(true);
    expect(await box(".main .top-bar")).toEqual(bar);
    expect(await box(".side-bar")).toEqual(side);
    expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
  }, 30_000);

  test("UX20 Sites: split under its top bar at 820 by 1,180 and at 1,280 (hosts and addresses scroll on their own)", async () => {
    await forgetChoice();
    await size(820, 1180);
    await page!.go(`${origin}/sites/${ids.host}`);
    expect(await page!.until(`document.querySelector('${pane("sites-list")} .ld-entry') && document.querySelector('${pane("sites-detail")} a')`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".sites-columns")`)).toBe(true);
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('${pane("sites-detail")}')).overflowY`)).toBe("auto");
    await size(1280, 800);
    expect(await page!.until(`document.querySelector('${pane("sites-list")}') && document.querySelector('${pane("sites-detail")}') && document.querySelector(".side-bar").getBoundingClientRect().width === 240`)).toBe(true);
    expect(await page!.until(`document.querySelector('${pane("sites-detail")} a')`)).toBe(true);
    const hosts = await box(pane("sites-list"));
    expect(await page!.until(`(() => { const p = document.querySelector('${pane("sites-detail")}'); if (!p.querySelector(".spacer")) p.append(Object.assign(document.createElement("div"), { className: "spacer", style: "height: 3000px; flex: none" })); p.scrollTop = 600; return p.scrollTop === 600; })()`)).toBe(true);
    expect(await box(pane("sites-list"))).toEqual(hosts);
    expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
  }, 30_000);

  test("UX20 Waiting's list and an ask each scroll on their own", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/waiting/${ids.run}`);
    expect(await page!.until(`document.querySelector('${pane("waiting-list")} .ld-entry') && document.querySelector('${pane("waiting-detail")} .ld-detail-title')`)).toBe(true);
    await page!.evaluate(`for (const id of ["waiting-list", "waiting-detail"]) document.querySelector('.main [data-pane="' + id + '"]').append(Object.assign(document.createElement("div"), { style: "height: 3000px; flex: none" }))`);
    const list = await box(`${pane("waiting-list")} .ld-entry`);
    await page!.evaluate(`document.querySelector('${pane("waiting-detail")}').scrollTop = 500`);
    expect(await page!.until(`document.querySelector('${pane("waiting-detail")}').scrollTop === 500`)).toBe(true);
    expect(await box(`${pane("waiting-list")} .ld-entry`)).toEqual(list);
    const title = await box(`${pane("waiting-detail")} .ld-detail-title`);
    await page!.evaluate(`document.querySelector('${pane("waiting-list")}').scrollTop = 400`);
    expect(await page!.until(`document.querySelector('${pane("waiting-list")}').scrollTop === 400`)).toBe(true);
    expect(await box(`${pane("waiting-detail")} .ld-detail-title`)).toEqual(title);
    expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
  }, 30_000);

  test("UX20 the keys that scroll scroll the view's main pane from its title; each pane that scrolls is reached by Tab", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
    // Wait for initial place focus (all path columns + levels) to settle before focusing the title.
    expect(await page!.until(`document.activeElement?.closest('${many()}') !== null`)).toBe(true);
    const at = () => scrollTop(many());
    await page!.evaluate(`document.querySelector('${many()}').scrollTop = 0; document.querySelector(".main .top-bar-title").focus()`);
    await key("PageDown", "PageDown", 34);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop > 300`)).toBe(true);
    await key("Home", "Home", 36);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop === 0`)).toBe(true);
    await key(" ", "Space", 32);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop > 300`)).toBe(true);
    await key("End", "End", 35);
    expect(await page!.until(`(() => { const p = document.querySelector('${many()}'); return p.scrollTop + p.clientHeight >= p.scrollHeight - 1; })()`)).toBe(true);
    const end = await at();
    await key("ArrowUp", "ArrowUp", 38);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop < ${end}`)).toBe(true);
    const up = await at();
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop > ${up}`)).toBe(true);
    // The other columns did not move.
    expect(await scrollTop(pane("column:top"))).toBe(0);
    const panes = await page!.evaluate<{ name: string; reached: boolean; named: boolean }[]>(`[...document.querySelectorAll(".main [data-pane]")].map(p => ({ name: p.dataset.pane, reached: p.tabIndex === 0 || !!p.querySelector("a[href], button:not([disabled]), input, select, textarea, [tabindex='0']"), named: !!p.getAttribute("aria-label") }))`);
    expect(panes.length).toBeGreaterThan(2);
    for (const one of panes) expect(one).toEqual({ name: one.name, reached: true, named: true });
    await page!.go(`${origin}/atoms`);
    expect(await page!.until(`document.querySelector('${pane("inspector")}') && document.querySelector('${pane("inspector")}').tabIndex === 0`)).toBe(true);
  }, 30_000);

  test("UX1, UX20 a phone on its side keeps the tab bar and the page's scroll; a short window on a desk keeps the frame; the side bar's places scroll on their own", async () => {
    await size(844, 390, { touch: true });
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".tab-bar") && document.querySelectorAll(".atoms-phone-list .phone-atom-row").length >= 10`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar")`)).toBe(false);
    await page!.evaluate("window.scrollTo(0, 600)");
    expect(await page!.until("window.scrollY === 600")).toBe(true);
    // A window as short on a desk: the frame where the browser says its pointer is fine (a mouse), the
    // tab bar where it says it has none (Chrome with no window on Linux reports no pointer, and no
    // protocol command makes it report one).
    await size(1280, 480);
    const fine = await page!.evaluate<boolean>(`matchMedia("(hover: hover) and (pointer: fine)").matches`);
    expect(await page!.until(fine ? `document.querySelector(".side-bar") && !document.querySelector(".tab-bar")` : `document.querySelector(".tab-bar") && !document.querySelector(".side-bar")`)).toBe(true);
    if (fine) expect(await page!.evaluate<number>("window.scrollY")).toBe(0);
    // Its places scroll on their own, the head and the foot staying, the last place come into view.
    await size(1280, 520);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".side-bar")`)).toBe(true);
    await page!.evaluate(`document.documentElement.style.fontSize = "250%"`);
    expect(await page!.until(`document.querySelector(".side-body").scrollHeight > document.querySelector(".side-body").clientHeight`)).toBe(true);
    await page!.evaluate(`(() => { const b = document.querySelector(".side-body"); b.scrollTop = b.scrollHeight; })()`);
    const body = (await box(".side-body"))!;
    const last = (await box(".side-settings"))!;
    expect(last.bottom).toBeLessThanOrEqual(body.bottom + 0.5);
    expect(last.top).toBeGreaterThanOrEqual(body.top);
    expect((await box(".side-foot"))!.bottom).toBeLessThanOrEqual(520);
    expect((await box(".side-head"))!.top).toBe(0);
    await page!.evaluate(`document.documentElement.style.fontSize = ""`);
  }, 30_000);

  test("UX20 printed, a view in panes prints its main pane whole and its inspector after it, leaving out the panes beside them; the frame is held as the screen has it", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
    // A real print (the paper narrower than the screen): the view never redrawn as phone list.
    await page!.evaluate(`window.__stacked = false; new MutationObserver(() => { if (document.querySelector(".atoms-phone-list") || !document.querySelector(".atoms-columns")) window.__stacked = true; }).observe(document.body, { subtree: true, childList: true })`);
    const pdf = await page!.send("Page.printToPDF", { paperWidth: 8.5, paperHeight: 11 });
    expect(String(pdf.data).length).toBeGreaterThan(1000);
    await nextFrames(page!, 4);
    expect(await page!.evaluate<boolean>("window.__stacked")).toBe(false);
    // What the print stylesheet lays out.
    await page!.send("Emulation.setEmulatedMedia", { media: "print", features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    try {
      expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length === 100`)).toBe(true);
      const printed = await page!.evaluate<{ top: string; main: string; inspector: string; clipped: boolean; lastRow: number }>(`(() => {
        const main = document.querySelector('${many()}');
        return { top: getComputedStyle(document.querySelector('${pane("column:top")}')).display, main: getComputedStyle(main).display, inspector: getComputedStyle(document.querySelector('${pane("inspector")}')).display, clipped: main.scrollHeight > main.clientHeight + 1, lastRow: [...main.querySelectorAll(".col-row")].at(-1).getBoundingClientRect().bottom };
      })()`);
      expect(printed.top).toBe("none");
      expect(printed.main).not.toBe("none");
      expect(printed.inspector).not.toBe("none");
      expect(printed.clipped).toBe(false);
      expect(printed.lastRow).toBeGreaterThan(2000);
    } finally {
      await size(1280, 800);
      await page!.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    }
  }, 30_000);

  test("UX20 printed, a view prints what is open in it: a host's addresses beside the hosts, an ask beside the list", async () => {
    await size(1280, 800);
    const printedPanes = async () => {
      await page!.send("Emulation.setEmulatedMedia", { media: "print", features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      try {
        return await page!.evaluate<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll(".main [data-pane]")].map(p => [p.dataset.pane, getComputedStyle(p).display]))`);
      } finally {
        await page!.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      }
    };
    await page!.go(`${origin}/sites/${ids.host}`);
    expect(await page!.until(`document.querySelectorAll('${pane("sites-detail")} a').length >= 30`)).toBe(true);
    await page!.send("Page.printToPDF", { paperWidth: 8.5, paperHeight: 11 });
    await nextFrames(page!, 4);
    expect(await page!.evaluate<number>(`document.querySelectorAll('${pane("sites-detail")} a').length`)).toBeGreaterThanOrEqual(30);
    const sites = await printedPanes();
    expect(sites["sites-list"]).toBe("none");
    expect(sites["sites-detail"]).not.toBe("none");
    await page!.go(`${origin}/waiting/${ids.run}`);
    expect(await page!.until(`document.querySelector('${pane("waiting-detail")} .ld-detail-title')`)).toBe(true);
    await page!.send("Page.printToPDF", { paperWidth: 8.5, paperHeight: 11 });
    await nextFrames(page!, 4);
    expect(await page!.evaluate<boolean>(`!!document.querySelector('${pane("waiting-detail")} .ld-detail-title')`)).toBe(true);
    const waiting = await printedPanes();
    expect(waiting["waiting-list"]).toBe("none");
    expect(waiting["waiting-detail"]).not.toBe("none");
    // On wide ListDetail, nothing opens by itself when no id is named so the list prints.
    await page!.go(`${origin}/waiting`);
    expect(await page!.until(`document.querySelector('${pane("waiting-list")} .ld-entry') && !document.querySelector('${pane("waiting-detail")} .ld-detail-title')`)).toBe(true);
    const autoDetail = await printedPanes();
    expect(autoDetail["waiting-list"]).not.toBe("none");
    expect(autoDetail["waiting-detail"]).toBe("none");
    // A view of one pane prints it: Home, You, and Atoms as a list on a phone.
    await size(390, 844, { touch: true });
    for (const [path, id] of [["/", "home"], ["/you", "you"], [`/atoms/${ids.many}`, `phone:list:${ids.many}`]] as const) {
      await page!.go(`${origin}${path}`);
      expect(await page!.until(`document.querySelector('${pane(id)}')`)).toBe(true);
      expect([path, (await printedPanes())[id]]).toEqual([path, expect.not.stringMatching(/^none$/)]);
    }
    await size(1280, 800);
  }, 30_000);

  test("UX21 the side bar becomes a rail by its button, which stays where it was and keeps the focus, its name now the other", async () => {
    await forgetChoice();
    await platform("MacIntel");
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".side-toggle")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".side-toggle").getAttribute("aria-label")`)).toBe("Hide side bar");
    expect(await page!.evaluate<string>(`document.querySelector(".side-toggle").getAttribute("aria-keyshortcuts")`)).toBe("Control+Meta+S");
    const where = await box(".side-toggle");
    await page!.evaluate(`document.querySelector(".side-toggle").focus(); document.querySelector(".side-toggle").click()`);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.getAttribute("aria-label") === "Show side bar"`);
    expect(await box(".side-toggle")).toEqual(where);
    const expectedRailWidth = await page!.evaluate<number>(`matchMedia("(hover: none), (pointer: coarse)").matches ? 76 : 44 + 2 * 12`);
    expect((await box(".side-bar"))!.width).toBeCloseTo(expectedRailWidth, 0);
    // The Waiting badge is read on its own (passively) after the frame is drawn: wait for it, not for time.
    expect(await page!.until(`[...document.querySelectorAll(".side-bar.rail button")].some(b => b.getAttribute("aria-label") === "Waiting, 1")`)).toBe(true);
    const controls = await page!.evaluate<{ name: string; width: number; height: number }[]>(`[...document.querySelectorAll(".side-bar.rail button")].filter(b => !b.closest("[inert]")).map(b => ({ name: b.getAttribute("aria-label") || b.textContent.trim(), width: b.getBoundingClientRect().width, height: b.getBoundingClientRect().height }))`);
    expect(controls.map(c => c.name)).toEqual(["Show side bar", "Search", "Home", "Waiting, 1", "Atoms", "Sites", "Activity", "Settings", `You, ${ADMIN.name}`]);
    for (const control of controls) {
      expect(control.width).toBeGreaterThanOrEqual(44);
      expect(control.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page!.evaluate<string>(`document.querySelector(".side-bar.rail .side-badge").textContent.trim()`)).toBe("1");
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".side-bar.rail .side-badge")).position`)).toBe("absolute");
    // The place one is in, told by its sign in the accent's ink, as on the tab bar.
    const ink = await page!.evaluate<{ atoms: string; home: string; accent: string }>(`(() => {
      const probe = document.createElement("div");
      probe.style.color = "var(--accent-ink)";
      document.body.append(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const place = name => [...document.querySelectorAll(".side-place")].find(b => b.textContent.includes(name));
      return { atoms: getComputedStyle(place("Atoms")).color, home: getComputedStyle(place("Home")).color, accent };
    })()`);
    expect(ink.atoms).toBe(ink.accent);
    expect(ink.home).not.toBe(ink.accent);
    // The rail does not slide with a stack: it is pictured apart, as the side bar is (UX18).
    expect(await page!.evaluate<string>(`(() => { document.documentElement.dataset.move = "down"; const name = getComputedStyle(document.querySelector(".side-bar.rail")).viewTransitionName; delete document.documentElement.dataset.move; return name; })()`)).toBe("side-bar");
    // You, opened by the avatar, is told the same way.
    await page!.evaluate(`document.querySelector(".side-you").click()`);
    expect(await page!.until(`location.pathname === "/you" && document.querySelector(".side-you").getAttribute("aria-current") === "page"`)).toBe(true);
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".side-you .avatar")).boxShadow`)).toContain(ink.accent);
    expect(await page!.evaluate<number>(`Math.round(document.querySelector(".side-you .avatar").getBoundingClientRect().width)`)).toBe(32);
    expect(await page!.evaluate<boolean>(`document.querySelector(".side-you .avatar").classList.contains("small")`)).toBe(false);
    // You is drawn, its title taking the focus (UX4), before the button is pressed again.
    expect(await page!.until(`document.querySelector(".you") && document.activeElement?.matches(".top-bar-title")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-toggle").focus(); document.querySelector(".side-toggle").click()`);
    expect(await page!.until(`!document.querySelector(".side-bar.rail")`)).toBe(true);
    await page!.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".side-you .avatar")).boxShadow`)).not.toContain(ink.accent);
    const desktopAlign = await page!.evaluate<{ delta: number; avatarW: number; isSmall: boolean }>(`(() => {
      const who = document.querySelector(".side-you .who").getBoundingClientRect().left;
      const settings = document.querySelector(".side-settings .side-place-label").getBoundingClientRect().left;
      const av = document.querySelector(".side-you .avatar");
      return { delta: Math.abs(who - settings), avatarW: Math.round(av.getBoundingClientRect().width), isSmall: av.classList.contains("small") };
    })()`);
    expect(desktopAlign.delta).toBeLessThanOrEqual(0.5);
    expect(desktopAlign.avatarW).toBe(24);
    expect(desktopAlign.isSmall).toBe(true);
    await expectFocus(page!, `document.activeElement?.getAttribute("aria-label") === "Hide side bar"`);
    expect(await box(".side-toggle")).toEqual(where);
  }, 30_000);

  test("open sidebar aligns the person's name with Settings on touch screens", async () => {
    const touchPage = await openChrome(chrome!);
    try {
      await touchPage.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await resize(touchPage, { width: 1280, height: 800, mobile: true }, `innerWidth === 1280`);
      await touchPage.go(`${origin}/`);
      expect(await touchPage.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (await touchPage.evaluate<boolean>(`document.querySelector(".sign-in") !== null`)) {
        await showPasswordSignIn(touchPage);
        await touchPage.evaluate(`(() => {
          const inputs = [...document.querySelectorAll(".sign-in input")];
          const set = (el, v) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          set(inputs[0], ${JSON.stringify(ADMIN.name)});
          set(inputs[1], ${JSON.stringify(ADMIN.password)});
        })()`);
        expect(await touchPage.press("Sign in")).toBe(true);
      }
      expect(await touchPage.until(`document.querySelector(".side-bar:not(.rail) .side-you .who") !== null && document.querySelector(".side-settings .side-place-label") !== null`)).toBe(true);
      await touchPage.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const touchAlign = await touchPage.evaluate<{ delta: number; avatarW: number; hoverFine: boolean }>(`(() => {
        const who = document.querySelector(".side-you .who").getBoundingClientRect().left;
        const settings = document.querySelector(".side-settings .side-place-label").getBoundingClientRect().left;
        const avatarW = Math.round(document.querySelector(".side-you .avatar").getBoundingClientRect().width);
        return { delta: Math.abs(who - settings), avatarW, hoverFine: matchMedia("(hover: hover) and (pointer: fine)").matches };
      })()`);
      expect(touchAlign.hoverFine).toBe(false);
      expect(touchAlign.delta).toBeLessThanOrEqual(0.5);
      expect(touchAlign.avatarW).toBe(24);
    } finally {
      await touchPage.close();
    }
  }, 60_000);

  test("UX21 a hint names what a press would do now: on keyboard focus at once, on hover after a rest, from one control to the next at once; a press or Escape hides it; the rail never opens by hovering", async () => {
    await size(1280, 800);
    await platform("MacIntel");
    await page!.go(`${origin}/`);
    await page!.evaluate(`localStorage.setItem("atom.side-bar", "rail")`);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    const railWidth = (await box(".side-bar"))!.width;
    const hint = () => page!.evaluate<string | null>(`document.querySelector(".hint")?.firstChild?.textContent ?? null`);
    const centre = (selector: string) => page!.evaluate<{ x: number; y: number }>(`(() => { const b = ${selector}.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    const place = (name: string) => `[...document.querySelectorAll(".side-place")].find(b => b.textContent.includes(${JSON.stringify(name)}))`;
    await page!.evaluate(`${place("Atoms")}.focus()`);
    expect(await page!.until(`document.querySelector(".hint")?.textContent === "Atoms"`)).toBe(true);
    expect((await box(".hint"))!.left).toBeGreaterThanOrEqual((await box(".side-bar"))!.right);
    await page!.evaluate("document.activeElement.blur()");
    expect(await page!.until(`!document.querySelector(".hint")`)).toBe(true);
    // The pointer's rest of 500 ms waits for the test, not for the clock.
    const rests = await holdTimers(page!, 500);
    const sites = await centre(place("Sites"));
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sites.x, y: sites.y });
    // Not at once: after the pointer has rested.
    expect(await page!.until(`window.__held.waiting() === 1`)).toBe(true);
    expect(await hint()).toBe(null);
    expect(await rests.runOut()).toBe(1);
    expect(await page!.until(`document.querySelector(".hint")?.textContent === "Sites"`)).toBe(true);
    expect((await box(".side-bar"))!.width).toBe(railWidth);
    // From one control to the next, at once: with no rest to wait for.
    const home = await centre(place("Home"));
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: home.x, y: home.y });
    expect(await page!.until(`document.querySelector(".hint")?.textContent === "Home"`)).toBe(true);
    expect(await rests.begun()).toBe(1);
    await rests.release();
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 });
    expect(await page!.until(`!document.querySelector(".hint")`)).toBe(true);
    // The key in its own quieter words; Escape hides the hint.
    await page!.evaluate(`document.querySelector(".side-search").focus()`);
    expect(await page!.until(`document.querySelector(".hint .hint-key")?.textContent === "⌘K"`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`!document.querySelector(".hint")`)).toBe(true);
    await page!.evaluate("document.activeElement.blur()");
    // A press with the mouse hides the hint, and the focus it gives shows none with the old name.
    const toggle = await centre(`document.querySelector(".side-toggle")`);
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: toggle.x, y: toggle.y });
    expect(await page!.until(`document.querySelector(".hint")?.firstChild?.textContent === "Show side bar"`)).toBe(true);
    await pressMouse(page!, `document.querySelector(".side-toggle")`);
    expect(await page!.until(`!document.querySelector(".side-bar.rail") && !document.querySelector(".hint")`)).toBe(true);
    // timer-wait: confirm clicked toggle does not re-show hint past 500 ms
    await Bun.sleep(700);
    expect(await hint()).toBe(null);
    // At the next hover it names what a press does now, beside the button (whole: not at the side bar's edge).
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: toggle.x, y: toggle.y });
    expect(await page!.until(`document.querySelector(".hint")?.firstChild?.textContent === "Hide side bar"`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".hint .hint-key").textContent`)).toBe("⌃⌘S");
    const gap = (await box(".hint"))!.left - (await box(".side-toggle"))!.right;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(12);
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 });
  }, 30_000);

  test("UX21 the whole side bar's foot is one row opening You with no Sign out, and a long name shortens", async () => {
    await forgetChoice();
    await size(1280, 800);
    await signIn(OTHER);
    try {
      expect(await page!.until(`document.querySelector(".side-bar:not(.rail) .side-you")`)).toBe(true);
      const foot = await page!.evaluate<{ inside: boolean; hit: boolean; hasSignOut: boolean; buttonCount: number; nameCut: boolean }>(`(() => {
        const you = document.querySelector(".side-you");
        const bar = document.querySelector(".side-bar").getBoundingClientRect();
        const b = you.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        const who = document.querySelector(".side-you .who");
        return {
          inside: b.left >= bar.left && b.right <= bar.right,
          hit: hit === you || you.contains(hit),
          hasSignOut: document.querySelector(".side-bar").textContent.includes("Sign out"),
          buttonCount: document.querySelectorAll(".side-foot button").length,
          nameCut: who.scrollWidth > who.clientWidth && getComputedStyle(who).textOverflow === "ellipsis",
        };
      })()`);
      expect(foot).toEqual({ inside: true, hit: true, hasSignOut: false, buttonCount: 1, nameCut: true });
      await page!.evaluate(`document.querySelector(".side-you").click()`);
      expect(await page!.until(`location.pathname === "/you" && [...document.querySelectorAll(".you-sign-out button")].some(b => b.textContent.trim() === "Sign out")`)).toBe(true);
    } finally {
      await signIn(ADMIN);
    }
  }, 30_000);

  test("UX21 the rail's Search opens ⌘K and its avatar You", async () => {
    await size(1280, 800);
    await page!.evaluate(`localStorage.setItem("atom.side-bar", "rail")`);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-you").click()`);
    expect(await page!.until(`location.pathname === "/you" && document.querySelector(".you")`)).toBe(true);
  }, 30_000);

  test("UX21 ⌃⌘S where the platform is Apple's, nothing on another, nothing while ⌘K or a sheet is open; the view takes the room in --quick", async () => {
    await forgetChoice();
    await size(1280, 800);
    await platform("MacIntel");
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".side-bar") && !document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    await nextFrames(page!);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
    // A sheet open (New folder via + New menu): the key does nothing.
    expect(await clickWhen(page!, `document.querySelector('.main .top-bar button[aria-label="New"]')`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "New folder")`)).toBe(true);
    expect(await page!.until(`document.querySelector("dialog[open]")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    await nextFrames(page!);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`!document.querySelector("dialog[open]")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    expect(await page!.until(`!document.querySelector(".side-bar.rail")`)).toBe(true);
    // The letter S where the layout gives a Latin one (Dvorak's S is on QWERTY's O), not the key where QWERTY has S.
    await key("s", "KeyO", 79, 2 | 4);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("o", "KeyS", 83, 2 | 4);
    await nextFrames(page!);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    expect(await page!.until(`!document.querySelector(".side-bar.rail")`)).toBe(true);
    // A layout with no Latin letters (Russian): the key where QWERTY has S.
    await key("ы", "KeyS", 83, 2 | 4);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await key("ы", "KeyS", 83, 2 | 4);
    expect(await page!.until(`!document.querySelector(".side-bar.rail")`)).toBe(true);
    // With the button's hint up, the key leaves it naming what a press would do now, beside the rail.
    const toggle = await page!.evaluate<{ x: number; y: number }>(`(() => { const b = document.querySelector(".side-toggle").getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: toggle.x, y: toggle.y });
    expect(await page!.until(`document.querySelector(".hint")?.firstChild?.textContent === "Hide side bar"`)).toBe(true);
    await key("s", "KeyS", 83, 2 | 4);
    expect(await page!.until(`document.querySelector(".side-bar.rail") && document.querySelector(".hint")?.firstChild?.textContent === "Show side bar"`)).toBe(true);
    expect((await box(".hint"))!.left).toBeGreaterThanOrEqual((await box(".side-bar"))!.right);
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 });
    await key("s", "KeyS", 83, 2 | 4);
    expect(await page!.until(`!document.querySelector(".side-bar.rail")`)).toBe(true);
    // The side bar's head is the height of the view's top bar, its line continuing the top bar's.
    const head = (await box(".side-head"))!;
    const bar = (await box(".main .top-bar"))!;
    expect(Math.abs(head.bottom - bar.bottom)).toBeLessThanOrEqual(0.5);
    await platform("Linux x86_64");
    await page!.reload();
    expect(await page!.until(`document.querySelector(".side-bar")`)).toBe(true);
    expect(await page!.evaluate<string | null>(`document.querySelector(".side-toggle").getAttribute("aria-keyshortcuts")`)).toBe(null);
    await key("s", "KeyS", 83, 2 | 4);
    await nextFrames(page!);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".side-bar.rail")`)).toBe(false);
    await size(1280, 800, { motion: "no-preference" });
    expect(await page!.until(`getComputedStyle(document.querySelector(".shell.wide")).transitionDuration === "0.16s"`)).toBe(true);
    await size(1280, 800);
    expect(await page!.until(`getComputedStyle(document.querySelector(".shell.wide")).transitionDuration === "0s"`)).toBe(true);
    await platform("MacIntel");
  }, 30_000);

  test("UX21 the choice is this browser's: kept after a reload, read before the first drawing, in no cookie, kept after signing out and in as another", async () => {
    await size(1280, 800);
    await page!.go(`${origin}/`);
    await page!.evaluate(`localStorage.setItem("atom.side-bar", "rail")`);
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
    // A choice made holds at every width; with none, a rail where whole would leave Atoms' pane narrower than 62.5 rem (below 1,240).
    await size(1400, 800);
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await forgetChoice();
    await size(1200, 800);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".side-bar.rail")`)).toBe(true);
    await size(1280, 800);
    expect(await page!.until(`document.querySelector(".side-bar") && !document.querySelector(".side-bar.rail")`)).toBe(true);
    await size(600, 800, { touch: true });
    expect(await page!.until(`document.querySelector(".tab-bar") && !document.querySelector(".side-bar")`)).toBe(true);
  }, 60_000);

  test("UX1, UX21 Atoms keeps its chosen view on desktop and tablet with whole or rail sidebar, and uses Phone list below 700 px", async () => {
    await forgetChoice();
    await size(1180, 820);
    await page!.go(`${origin}/atoms/${ids.many}`);
    // With no choice made at 1,180, a rail, and Atoms in columns beside it.
    expect(await page!.until(`document.querySelector(".atoms-columns") && document.querySelector(".side-bar.rail")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-toggle").click()`);
    expect(await page!.until(`document.querySelector(".atoms-columns") && document.querySelector(".side-bar:not(.rail)")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".side-toggle").click()`);
    expect(await page!.until(`document.querySelector(".atoms-columns") && document.querySelector(".side-bar.rail")`)).toBe(true);
    await size(390, 844, { touch: true });
    expect(await page!.until(`document.querySelector(".atoms-phone-list")`)).toBe(true);
    await size(1280, 800);
    await forgetChoice();
  }, 30_000);

  test("UX20 the columns are a whole number of columns wide: a deep way rests with a whole column at the leading edge, its sign seen; where all fit, nothing scrolls", async () => {
    const rest = () => page!.evaluate<{ snap: string; align: string; leadingWhole: boolean; signSeen: boolean; endSeen: boolean; whole: boolean }>(`(() => {
      const columns = document.querySelector(".columns");
      const all = [...columns.querySelectorAll(":scope > .column")];
      const box = columns.getBoundingClientRect();
      const seen = c => c.getBoundingClientRect();
      const leading = all.find(c => seen(c).right > box.left + 1);
      const sign = leading.querySelector(".col-row .atom-kind-icon");
      const end = all.at(-1);
      const width = parseFloat(getComputedStyle(all[0]).width);
      return { snap: getComputedStyle(columns).scrollSnapType, align: getComputedStyle(all[0]).scrollSnapAlign, leadingWhole: Math.abs(seen(leading).left - box.left) <= 1, signSeen: sign !== null && sign.getBoundingClientRect().left >= box.left, endSeen: seen(end).right <= box.left + columns.clientWidth + 1, whole: Math.abs(columns.clientWidth / width - Math.round(columns.clientWidth / width)) < 0.01 };
    })()`);
    const want = { snap: "x", align: "start", leadingWhole: true, signSeen: true, endSeen: true, whole: true };
    for (const [width, height, choice] of [[1280, 800, "whole"], [1280, 800, "rail"], [1180, 820, null], [1068, 800, "rail"]] as const) {
      await forgetChoice();
      if (choice !== null) await page!.evaluate(`localStorage.setItem("atom.side-bar", "${choice}")`);
      await size(width, height);
      await page!.go(`${origin}/atoms/${ids.deep}`);
      expect(await page!.until(`(() => { const columns = document.querySelector(".columns"); if (!columns || columns.scrollLeft <= 0) return false; const all = [...columns.querySelectorAll(":scope > .column")]; if (all.length < 9) return false; const box = columns.getBoundingClientRect(); const leading = all.find(c => c.getBoundingClientRect().right > box.left + 1); const end = all.at(-1); return Boolean(leading && leading.querySelector(".col-row .atom-kind-icon") && Math.abs(leading.getBoundingClientRect().left - box.left) <= 1 && end.getBoundingClientRect().right <= box.left + columns.clientWidth + 1); })()`)).toBe(true);
      expect([width, choice, await rest()]).toEqual([width, choice, want]);
    }
    // All the columns fit: no scroll, no sideways scroll bar.
    await forgetChoice();
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
    expect(await page!.evaluate<boolean>(`(() => { const c = document.querySelector(".columns"); return c.scrollWidth === c.clientWidth; })()`)).toBe(true);
  }, 60_000);

  test("UX22 the way is read from the leading edge, over the rows' signs, for Atoms and Sites; a long way folding its first folders; a phone reading bar's title in the middle", async () => {
    await forgetChoice();
    await size(1280, 800);
    const rowsEdge = (selector: string) => page!.evaluate<number>(`(() => { const row = document.querySelector(${JSON.stringify(selector)}); return row.getBoundingClientRect().left + parseFloat(getComputedStyle(row).paddingLeft); })()`);
    const firstWord = () => page!.evaluate<number>(`(() => { const crumb = document.querySelector(".main .crumbs .crumb"); return crumb.getBoundingClientRect().left + parseFloat(getComputedStyle(crumb).paddingLeft); })()`);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".main .top-bar.lead .crumbs .crumb") && document.querySelector('${pane("column:top")} .col-row')`)).toBe(true);
    expect(await untilLaidOut(page!, ".main .crumbs .crumb")).toBe(true);
    await page!.evaluate(`document.querySelector(".columns").scrollLeft = 0`);
    expect(Math.abs((await firstWord()) - (await rowsEdge(`${pane("column:top")} .col-row`)))).toBeLessThanOrEqual(8);
    expect(await page!.evaluate<boolean>(`document.querySelector(".main .crumbs").classList.contains("cut")`)).toBe(false);
    await page!.go(`${origin}/sites/${ids.host}`);
    expect(await page!.until(`document.querySelector(".main .top-bar.lead .crumbs .crumb") && document.querySelector('${pane("sites-list")} .ld-entry')`)).toBe(true);
    expect(await untilLaidOut(page!, ".main .crumbs .crumb")).toBe(true);
    expect(Math.abs((await firstWord()) - (await rowsEdge(`${pane("sites-list")} .ld-entry`)))).toBeLessThanOrEqual(10);
    expect(await page!.evaluate<string>(`document.querySelector(".main .crumbs [aria-current='location']").textContent.trim()`)).toBe("frame.localhost");
    await page!.go(`${origin}/atoms/${ids.deep}`);
    expect(await page!.until(`document.querySelector(".main .crumbs .crumb-more")`)).toBe(true);
    const bar = (await box(".main .top-bar .crumbs"))!;
    const end = (await box(".main .crumbs [aria-current='location']"))!;
    expect(end.right).toBeLessThanOrEqual(bar.right + 0.5);
    expect(await page!.evaluate<string>(`document.querySelector(".main .crumbs .crumb-more").getAttribute("aria-label")`)).toBe("Earlier steps");
    // Sites shares the same Crumbs folding and never cuts off the left edge.
    expect(await page!.evaluate<boolean>(`!document.querySelector(".main .crumbs.cut")`)).toBe(true);

    // A two-step path at 1440 is shown whole ("My Atoms" included), no premature folding.
    await size(1440, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelector(".main .crumbs .crumb") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".main .crumbs .crumb-more") === null`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".main .crumbs").textContent`)).toContain("My Atoms");

    // A folded path unfolds when the viewport widens from 760 to 1700.
    const unfoldFolder = await atom!.kernel.create({ parent_id: ids.many!, doc: { name: "Quarterly planning folder for unfold check", type: "atom.folder" } });
    await size(760, 800);
    await page!.go(`${origin}/atoms/${unfoldFolder.id}`);
    expect(await page!.until(`document.querySelector(".main .crumbs .crumb-more") !== null`)).toBe(true);
    await size(1700, 800);
    expect(await page!.until(`document.querySelector(".main .crumbs .crumb-more") === null`)).toBe(true);
    await atom!.kernel.remove(unfoldFolder.id);

    // "…" menu opens in top layer aligned to its button, non-bold, hit-testable, closes on outside press.
    await size(900, 800);
    await page!.go(`${origin}/atoms/${ids.deep}`);
    // Measured in the view's own bar, not in the one that waits for it.
    expect(await page!.until(`document.querySelector(".atoms-view-waiting") === null && document.querySelector(".main .crumbs .crumb-more") !== null`)).toBe(true);
    const moreBtnBox = (await box(".main .crumbs .crumb-more"))!;
    expect(await clickWhen(page!, `document.querySelector(".main .crumbs .crumb-more")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atom-menu") !== null && document.querySelector(".atom-menu-item") !== null`)).toBe(true);
    const menuCheck = await page!.evaluate<{ left: number; top: number; weight: number; hitSelf: boolean }>(`(() => {
      const menu = document.querySelector(".atom-menu");
      const first = menu.querySelector(".atom-menu-item");
      const mr = menu.getBoundingClientRect();
      const fr = first.getBoundingClientRect();
      const hit = document.elementFromPoint(fr.left + fr.width / 2, fr.top + fr.height / 2);
      return {
        left: mr.left,
        top: mr.top,
        weight: parseInt(getComputedStyle(first).fontWeight, 10) || 400,
        hitSelf: hit !== null && first.contains(hit),
      };
    })()`);
    expect(Math.abs(menuCheck.left - moreBtnBox.left)).toBeLessThanOrEqual(16);
    expect(Math.abs(menuCheck.top - moreBtnBox.bottom)).toBeLessThanOrEqual(16);
    expect(menuCheck.weight).toBeLessThan(600);
    expect(menuCheck.hitSelf).toBe(true);
    await page!.evaluate(`document.querySelector(".atom-menu-backdrop").click()`);
    expect(await page!.until(`document.querySelector(".atom-menu") === null`)).toBe(true);

    // Single h1 is the current name alone (no Back, "…", or hidden measuring copy).
    const h1Check = await page!.evaluate<{ count: number; hasMeasure: boolean; hasMore: boolean }>(`({
      count: document.querySelectorAll("h1").length,
      hasMeasure: document.querySelector("h1 .crumbs-measure") !== null,
      hasMore: document.querySelector("h1 .crumb-more") !== null,
    })`);
    expect(h1Check).toEqual({ count: 1, hasMeasure: false, hasMore: false });

    await size(390, 844, { touch: true });
    await page!.go(`${origin}/atoms/${ids.deepDoc}`);
    expect(await page!.until(`document.querySelector(".phone-read .top-bar-title")`)).toBe(true);
    const top = (await box(".main .top-bar"))!;
    const title = (await box(".main .top-bar-title"))!;
    expect(Math.abs(title.left + title.width / 2 - (top.left + top.width / 2))).toBeLessThan(2);
    await size(1280, 800);
  }, 30_000);

  test("UX4, UX20 arrow keys on a focused Atoms row move between rows and columns with roving focus, scrolling only to keep the focused row in view; title/body arrows still scroll the main pane", async () => {
    await forgetChoice();
    await size(1280, 800);
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);

    // Roving tabindex: exactly one mounted row in the virtualized column has tabindex="0"; the rest have "-1".
    const rovingInit = await page!.evaluate<{ zero: number; minusOne: number; firstTab: string | null }>(`(() => {
      const rows = [...document.querySelectorAll('${many()} .col-row')];
      return {
        zero: rows.filter(r => r.getAttribute("tabindex") === "0").length,
        minusOne: rows.filter(r => r.getAttribute("tabindex") === "-1").length,
        firstTab: rows[0]?.getAttribute("tabindex") ?? null,
      };
    })()`);
    expect(rovingInit.zero).toBe(1);
    expect(rovingInit.minusOne).toBeGreaterThanOrEqual(14);
    expect(rovingInit.firstTab).toBe("0");

    // Focus row 0: ArrowDown moves focus to exact row 1 ("Note 001", roving tabindex follows) without scrolling the column while row 1 is in view.
    await page!.evaluate(`document.querySelector('${many()}').scrollTop = 0; document.querySelector('${many()} .col-row').focus()`);
    const firstTitle = await page!.evaluate<string>(`document.activeElement.querySelector(".col-row-name").textContent`);
    expect(firstTitle).toBe("Note 000");
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.activeElement?.querySelector?.(".col-row-name")?.textContent === "Note 001"`)).toBe(true);
    expect(await scrollTop(many())).toBe(0);
    await expectFocus(page!, `document.activeElement?.getAttribute("tabindex") === "0"`);
    expect(await page!.evaluate<number>(`document.querySelectorAll('${many()} .col-row[tabindex="0"]').length`)).toBe(1);

    // ArrowUp returns focus to row 0.
    await key("ArrowUp", "ArrowUp", 38);
    expect(await page!.until(`document.activeElement?.querySelector?.(".col-row-name")?.textContent === ${JSON.stringify(firstTitle)}`)).toBe(true);

    // End moves focus to the last row ("Note 099") and scrolls the column to bring it into view; Home returns to the top.
    await key("End", "End", 35);
    expect(await page!.until(`document.activeElement?.querySelector?.(".col-row-name")?.textContent === "Note 099"`)).toBe(true);
    expect(await scrollTop(many())).toBeGreaterThan(200);
    await key("Home", "Home", 36);
    expect(await page!.until(`document.activeElement?.querySelector?.(".col-row-name")?.textContent === ${JSON.stringify(firstTitle)}`)).toBe(true);
    expect(await scrollTop(many())).toBe(0);

    // ArrowLeft moves focus from the `Many` column to its chosen parent row in the preceding column; ArrowRight moves back into `Many`.
    expect(await page!.until(`[...document.querySelectorAll('.columns .column [data-col-id]')].some(el => el.closest('[data-pane]')?.dataset.pane !== 'column:${ids.many}' && el.querySelector('.col-row-name')?.textContent === 'Many')`)).toBe(true);
    await key("ArrowLeft", "ArrowLeft", 37);
    await expectFocus(page!, `document.activeElement?.closest('[data-pane]')?.dataset.pane !== 'column:${ids.many}' && document.activeElement?.querySelector(".col-row-name")?.textContent === "Many"`);
    await key("ArrowRight", "ArrowRight", 39);
    await expectFocus(page!, `document.activeElement?.closest('[data-pane]')?.dataset.pane === 'column:${ids.many}'`);

    // ArrowLeft twice reaches column:top (`My Atoms`); ArrowDown to another root and ArrowRight opens that root's column and focuses its first child!
    await key("ArrowLeft", "ArrowLeft", 37);
    await key("ArrowLeft", "ArrowLeft", 37);
    await expectFocus(page!, `document.activeElement?.closest('[data-pane]')?.dataset.pane === "column:top"`);
    const topFirst = await page!.evaluate<string>(`document.activeElement.querySelector(".col-row-name").textContent`);
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.activeElement?.querySelector?.(".col-row-name")?.textContent !== ${JSON.stringify(topFirst)}`)).toBe(true);
    const topSecond = await page!.evaluate<{ title: string; id: string }>(`({ title: document.activeElement.querySelector(".col-row-name").textContent, id: document.activeElement.dataset.liveId })`);
    expect(topSecond.title).not.toBe(topFirst);
    await key("ArrowRight", "ArrowRight", 39);
    expect(await page!.until(`document.activeElement?.closest?.('[data-pane]')?.dataset.pane === 'column:${topSecond.id}' && document.activeElement === document.querySelector('[data-pane="column:${topSecond.id}"] .col-row')`)).toBe(true);

    // UX20 preserved: on `Many`, focusing the title OR nothing and pressing ArrowDown still scrolls the main pane.
    await page!.go(`${origin}/atoms/${ids.many}`);
    expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
    expect(await page!.until(`document.activeElement?.closest('${many()}') !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector('${many()}').scrollTop = 0; document.querySelector(".main .top-bar-title").focus()`);
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop > 0`)).toBe(true);
    await page!.evaluate(`document.querySelector('${many()}').scrollTop = 0; document.activeElement?.blur()`);
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.querySelector('${many()}').scrollTop > 0`)).toBe(true);

    // Inspector actions button (`inspector:actions`) is NOT hijacked by Columns' arrow handler.
    expect(await page!.until(`document.querySelector('[data-live-id="inspector:actions"]') !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector('[data-live-id="inspector:actions"]').focus()`);
    await key("ArrowDown", "ArrowDown", 40);
    await nextFrames(page!, 2);
    // focus-stayed: ArrowDown does not hijack focus from inspector:actions
    expect(await page!.evaluate<string | null>(`document.activeElement?.getAttribute("data-live-id") ?? null`)).toBe("inspector:actions");
  }, 45_000);

  test("UX20: once a key has scrolled the pane in a visit, a late-arriving ancestor column keeps focus on the title or body; plain arrival still focuses the row", async () => {
    await size(1280, 800);
    const mine = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, ids.admin!))!.id;
    const script = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__holdMineChildren = true;
        window.__mineHeld = [];
        window.__mineDone = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (window.__holdMineChildren && url.includes("/api/v1/atoms/${mine}/children")) {
            await new Promise(r => window.__mineHeld.push(r));
            const res = await orig(input, init);
            window.__mineDone++;
            return res;
          }
          return orig(input, init);
        };
      })();`,
    });
    try {
      // 1. Focus title, press End (scrolls pane), wait for ancestor column to finish loading -> focus stays on title and ArrowUp scrolls.
      await page!.go(`${origin}/atoms/${ids.many}`);
      expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
      expect(await page!.until(`window.__mineHeld.length > 0`)).toBe(true);
      await page!.evaluate(`document.querySelector('${many()}').scrollTop = 0; document.querySelector(".main .top-bar-title").focus()`);
      await key("End", "End", 35);
      expect(await page!.until(`(() => { const p = document.querySelector('${many()}'); return p.scrollTop + p.clientHeight >= p.scrollHeight - 1; })()`)).toBe(true);
      const end = await scrollTop(many());
      await page!.evaluate(`window.__mineHeld.splice(0).forEach(r => r())`);
      expect(await page!.until(`document.querySelectorAll('[data-pane="column:${mine}"] .col-row').length > 0`)).toBe(true);
      await page!.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      // focus-stayed: focus stayed on top-bar-title after ancestor column arrived
      expect(await page!.evaluate<boolean>(`document.activeElement?.classList.contains("top-bar-title") === true`)).toBe(true);
      await key("ArrowUp", "ArrowUp", 38);
      expect(await page!.until(`document.querySelector('${many()}').scrollTop < ${end}`)).toBe(true);
      // focus-stayed: focus stayed on top-bar-title after ArrowUp scrolled pane
      expect(await page!.evaluate<boolean>(`document.activeElement?.classList.contains("top-bar-title") === true`)).toBe(true);

      // 2. Focus on nothing (BODY), press End (scrolls pane), wait for ancestor column -> focus stays off rows and ArrowUp scrolls.
      await page!.go(`${origin}/atoms/${ids.many}`);
      expect(await page!.until(`document.querySelectorAll('${many()} .col-row').length >= 15`)).toBe(true);
      expect(await page!.until(`window.__mineHeld.length > 0`)).toBe(true);
      await page!.evaluate(`document.querySelector('${many()}').scrollTop = 0; document.activeElement?.blur()`);
      await key("End", "End", 35);
      expect(await page!.until(`(() => { const p = document.querySelector('${many()}'); return p.scrollTop + p.clientHeight >= p.scrollHeight - 1; })()`)).toBe(true);
      const bodyEnd = await scrollTop(many());
      await page!.evaluate(`window.__mineHeld.splice(0).forEach(r => r())`);
      expect(await page!.until(`document.querySelectorAll('[data-pane="column:${mine}"] .col-row').length > 0`)).toBe(true);
      await page!.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      expect(await page!.evaluate<boolean>(`document.activeElement === document.body`)).toBe(true);
      await key("ArrowUp", "ArrowUp", 38);
      expect(await page!.until(`document.querySelector('${many()}').scrollTop < ${bodyEnd}`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.activeElement === document.body`)).toBe(true);

      // 3. Plain arrival without any scroll key still focuses the first row inside Many once the ancestor arrives.
      await page!.go(`${origin}/atoms/${ids.many}`);
      expect(await page!.until(`window.__mineHeld.length > 0`)).toBe(true);
      await page!.evaluate(`window.__mineHeld.splice(0).forEach(r => r())`);
      expect(await page!.until(`document.activeElement?.closest('${many()}') !== null`)).toBe(true);
    } finally {
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: script.identifier }).catch(() => {});
    }
  }, 45_000);
});

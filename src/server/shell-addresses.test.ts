// SC1 to SC3 (the-shell-screens.md): the shell's addresses, in a Chrome with no window. A view
// has an address; going writes it into the history, and back, forward, a reload and a link show
// the view it says, asked anew; signing in keeps it. In CI the browser must be there; elsewhere,
// without one, the test says so and is skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import { askerOf } from "./signin/who";
import { archive } from "./registry/files/testing";
import { digestOf } from "./secrets";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, goOffline, goOnline, nextFrames, openChrome, requireChromeInCi, resize, showPasswordSignIn, signOut, type Page } from "./testing/chrome";
import { keepPrefs } from "./yours/prefs";
import { LINK_GONE, SAID } from "../shell/words";

const chrome = chromeOf();
requireChromeInCi(chrome, "SC1: CI has no Chrome to check the shell's addresses with");
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own password" };
const ENTRY = "dist/app/esm/index.js";
const MODULE = "export function createApp({ container }) { return { run(props) { container.textContent = props.atom.id; return { dispose() {} }; } }; }\n";

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
/** The atoms of the tests: a way of folders down from root's own directory, and a reader. */
const ids: Record<string, Id> = {};

/**
 * Who asks: a request of the test says so; a page is the guest where it set `as=guest`, the
 * reader where it set `as=reader`, else the root in a session; a real token (an app's) is
 * asked as Atom asks it.
 */
const sessions = new Map<string, string>();
const sessionFor = async (userId: Id): Promise<string> => {
  const hit = sessions.get(userId);
  if (hit !== undefined) return hit;
  const digest = digestOf((await atom!.kernel.transaction(tx => makeSession(tx, userId, "password"))).token);
  sessions.set(userId, digest);
  return digest;
};

const tested = async (req: Request): Promise<Asker> => {
  if (req.headers.get("authorization") !== null) return askerOf(atom!.gate, req);
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const cookie = req.headers.get("cookie") ?? "";
  if (cookie.includes("as=guest")) return { user: (await atom!.kernel.byUrn("user/guest"))!.id, how: "guest" };
  if (cookie.includes("as=reader")) return { user: ids.reader!, how: "session", session: await sessionFor(ids.reader!) };
  const rootId = (await atom!.kernel.byUrn("user/root"))!.id;
  return { user: rootId, how: "session", session: await sessionFor(rootId) };
};

async function ask(method: string, path: string, body?: unknown, as?: Id): Promise<{ status: number; body: any }> {
  const who = as ?? (await atom!.kernel.byUrn("user/root"))!.id;
  const raw = body instanceof Uint8Array;
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, "x-test-as": who };
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom!.port}${path}`, { method, headers, body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

const at = () => page!.evaluate<string>("location.pathname");
const crumbs = () => page!.evaluate<string>(`document.querySelector(".crumbs")?.textContent ?? ""`);
const atomsOf = (...names: string[]) => ["Atoms", ...names].join(" › ");
const named = async (id: Id) => (await atom!.kernel.get(id))!.name;
/** The way to an atom as the shell shows it: from root's own directory, called My Atoms (UX9). */
const shownWay = async (id: Id): Promise<string[]> => {
  const path = (await atom!.kernel.get(id))!.path;
  const own = (await atom!.kernel.byUrn("userdir/root"))!.id;
  return Promise.all(path.slice(path.indexOf(own)).map(async each => (each === own ? "My Atoms" : await named(each))));
};

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    askedBy: tested as unknown as (req: Request) => Asker,
    askedOnHost: tested as unknown as (req: Request) => Asker,
  });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;
  // An administrator who signs in with a password (SC3).
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  expect((await fetch(`${origin}/api/v1/setup`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ code, ...ADMIN }) })).status).toBe(201);
  ids.reader = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "reader@atom.test", type: "atom.user" } })).id;
  // A way down: root's directory › projects › 2026 › notes.
  const rootId = (await kernel.byUrn("user/root"))!.id;
  // FL2: show system roots and Columns view for root so the full Atoms first level (`Atoms › My Atoms › …`) is tested.
  await keepPrefs(kernel, rootId, { show_system_atoms: true, atoms_view: "columns" });
  const mine = (await kernel.child((await kernel.byUrn("userdirs"))!.id, rootId))!.id;
  ids.projects = (await kernel.create({ parent_id: mine, doc: { name: "projects", type: "atom.folder" } })).id;
  ids.year = (await kernel.create({ parent_id: ids.projects, doc: { name: "2026", type: "atom.folder" } })).id;
  ids.notes = (await kernel.create({ parent_id: ids.year, doc: { name: "notes", type: "atom.folder" } })).id;
  // A document, which an app opens and which shows its inspector, having nothing below it (UX11).
  ids.memo = (await kernel.create({ parent_id: ids.year, doc: { name: "memo", type: "atom" } })).id;
  // One the reader may get, under ones they may not (SC2).
  // A way of long names, longer than a top bar (UX1).
  let long = ids.year;
  for (const n of [1, 2, 3]) long = (await kernel.create({ parent_id: long, doc: { name: `A folder whose name goes on for a long while, number ${n}`, type: "atom.folder" } })).id;
  ids.long = long;
  // A folder of forty, to scroll (UX5).
  ids.many = (await kernel.create({ parent_id: ids.year, doc: { name: "many", type: "atom.folder" } })).id;
  for (let i = 1; i <= 40; i++) await kernel.create({ parent_id: ids.many, doc: { name: `item ${String(i).padStart(2, "0")}`, type: "atom" } });
  ids.shared = (await kernel.create({ parent_id: ids.year, doc: { name: "shared", type: "atom.folder" } })).id;
  const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: ids.shared, type: "atom.rbac" } });
  await kernel.create({ parent_id: list.id, doc: { name: ids.reader, type: "atom.rbac.user", role_id: (await kernel.byUrn("role/owner"))!.id } });
  // An app that opens folders, let by the root.
  const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
  expect((await ask("PUT", `/api/v1/registry/@sc1/viewer/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  expect((await ask("PUT", "/api/v1/registry/@sc1/viewer/1.0.0", { kind: "fnet.flow", doc: { app: { entry: ENTRY, opens: ["atom.folder", "atom"], asks: ["atom.get"] } }, files: { build: sent.digest } })).status).toBe(201);
  expect((await ask("PUT", "/api/v1/registry/@sc1/viewer/1.0.0/app", { app: true, opens: ["atom.folder", "atom"], grants: ["atom.get"] })).status).toBe(200);
  page = await openChrome(chrome);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

/** Opens the atom shown in the app `viewer`, allowing it where it is asked. */
async function openViewer(): Promise<void> {
  expect(await page!.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Open in Viewer")`)).toBe(true);
  expect(await page!.press("Open in Viewer")).toBe(true);
  await page!.until(`document.querySelector(".app-view") || document.querySelector(".consent-title")`);
  if (await page!.evaluate<boolean>(`!!document.querySelector(".consent-title")`)) {
    await page!.until(`(() => { const b = [...document.querySelectorAll("dialog[open] .sheet-actions button")].find(x => x.textContent?.trim() === "Allow"); return b && !b.disabled; })()`);
    expect(await page!.press("Allow")).toBe(true);
  }
  expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
  expect(await page!.until(`window.__keptOk === true || (!window.__keptPending && (window.__keptPending = true, fetch("/api/v1/me/apps").then(r => r.json()).then(d => { window.__keptOk = d.consents.length > 0; window.__keptPending = false; }), false))`)).toBe(true);
  await page!.evaluate(`delete window.__keptOk; delete window.__keptPending`);
}

/** Goes to an address as the shell's own links do, without a reload. */
const within = (path: string) => page!.evaluate(`history.pushState(null, "", ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent("popstate"))`);

/** As whom the page asks from now on. */
const as = (who: "guest" | "reader" | "root") => page!.evaluate(who === "root" ? `document.cookie = "as=; max-age=0; path=/"` : `document.cookie = "as=${who}; path=/"`);

describe.skipIf(chrome === null)("the shell's addresses (SC1 to SC3)", () => {
  test("SC1 SC3 an address opened by who has not signed in is the view shown once they sign in", async () => {
    await page!.go(origin);
    await as("guest");
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".sign-in")`)).toBe(true);
    expect(await at()).toBe(`/atoms/${ids.notes}`);
    // Signed in, by the form: the view the address says.
    await as("root");
    await showPasswordSignIn(page!);
    await page!.evaluate(`(() => {
      const form = document.querySelector(".sign-in form");
      form.querySelector('input[name="name"]').value = ${JSON.stringify(ADMIN.name)};
      form.querySelector('input[name="password"]').value = ${JSON.stringify(ADMIN.password)};
      form.requestSubmit();
    })()`);
    expect(await page!.until(`document.querySelector(".crumbs")?.textContent === ${JSON.stringify(atomsOf(...(await shownWay(ids.notes!))))}`)).toBe(true);
    expect(await at()).toBe(`/atoms/${ids.notes}`);
  }, 30_000);

  test("SC1 going writes its address into the history; back and forward show the view theirs says; a path of no view is Home at /", async () => {
    // My Atoms, at the first level, then projects in it.
    const first = (await atom!.kernel.byUrn("userdir/root"))!.id;
    const second = ids.projects!;
    const secondName = await named(second);
    const label = (id: Id) => (id === first ? "My Atoms" : secondName);
    await as("root");
    await page!.go(`${origin}/atoms`);
    expect(await page!.until(`document.querySelector(".atoms-columns")`)).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim().startsWith(${JSON.stringify(label(first))}))`)).toBe(true);
    expect(await page!.press(label(first))).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${first}"`)).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim().startsWith(${JSON.stringify(label(second))}))`)).toBe(true);
    expect(await page!.press(label(second))).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${second}"`)).toBe(true);
    expect(await crumbs()).toBe(atomsOf(label(first), label(second)));
    // Back, back: the way shortens; forward, forward: it comes again.
    await page!.evaluate("history.back()");
    expect(await page!.until(`location.pathname === "/atoms/${first}" && document.querySelector(".crumbs")?.textContent === ${JSON.stringify(atomsOf(label(first)))}`)).toBe(true);
    await page!.evaluate("history.back()");
    expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".crumbs")?.textContent === "Atoms"`)).toBe(true);
    await page!.evaluate("history.forward()");
    await page!.until(`location.pathname === "/atoms/${first}"`);
    await page!.evaluate("history.forward()");
    expect(await page!.until(`location.pathname === "/atoms/${second}" && document.querySelector(".crumbs")?.textContent === ${JSON.stringify(atomsOf(label(first), label(second)))}`)).toBe(true);
    // Another place is another step; back comes to the atom again.
    expect(await page!.press("Home")).toBe(true);
    expect(await page!.until(`location.pathname === "/" && document.querySelector(".home")`)).toBe(true);
    await page!.evaluate("history.back()");
    expect(await page!.until(`location.pathname === "/atoms/${second}" && document.querySelector(".atoms-columns")`)).toBe(true);
    // A path of no view: Home, at /.
    for (const path of ["/nowhere", "/atoms/a/b", "/files", "/sites/x/y"]) {
      await page!.go(`${origin}${path}`);
      expect([path, await page!.until(`document.querySelector(".home") && location.pathname === "/"`)]).toEqual([path, true]);
    }
    // SC1, UX21: /you is You at every width: on a wide screen the side bar's avatar opens it.
    await page!.go(`${origin}/you`);
    expect(await page!.until(`document.querySelector(".you") && location.pathname === "/you"`)).toBe(true);
  }, 30_000);

  test("SC2 a view opened from a link asks anew; an atom not there and one not to be seen are said in the same words", async () => {
    await as("root");
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".crumbs")?.textContent === ${JSON.stringify(atomsOf(...(await shownWay(ids.notes!))))}`)).toBe(true);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "notes"`)).toBe(true);
    const gone = async () => {
      expect(await page!.until(`document.querySelector(".banner")`)).toBe(true);
      return [await page!.evaluate<string>(`document.querySelector(".banner").textContent`), await at(), await crumbs()];
    };
    // Not there.
    await page!.go(`${origin}/atoms/${"0".repeat(26)}`);
    const nowhere = await gone();
    expect(nowhere).toEqual([LINK_GONE, "/atoms", "Atoms"]);
    // There, and not to be seen by the reader: the same.
    expect((await ask("GET", `/api/v1/atoms/${ids.projects}`, undefined, ids.reader)).status).toBe(404);
    await as("reader");
    await page!.go(`${origin}/atoms/${ids.projects}`);
    expect(await gone()).toEqual(nowhere);
    // One they may get, under ones they may not: the same.
    expect((await ask("GET", `/api/v1/atoms/${ids.shared}`, undefined, ids.reader)).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.shared}`);
    expect(await gone()).toEqual(nowhere);
    // Going on, the words go.
    expect(await page!.press("Home")).toBe(true);
    expect(await page!.until(`!document.querySelector(".banner") && document.querySelector(".home")`)).toBe(true);
  }, 30_000);

  test("SC1 UX1 UX4 UX5 on a wide screen, the atom a link opens is in view; the view names the page and takes the focus; Atom out of reach is said, not waited on", async () => {
    await as("root");
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "notes"`)).toBe(true);
    // The column of the atom chosen is in view, however deep its way: the first level, and a column for each folder on it, notes too, empty (UX11).
    expect(await page!.until(`(() => { const box = document.querySelector(".columns").getBoundingClientRect(); const all = document.querySelectorAll(".column"); const last = all[all.length - 1].getBoundingClientRect(); return all.length === ${(await shownWay(ids.notes!)).length + 1} && last.right <= box.right + 1 && last.left >= box.left - 1; })()`)).toBe(true);
    expect(await page!.evaluate<string>("document.title")).toBe("notes – avioos");
    // A way longer than the bar folds leading steps into "…" and keeps the last crumb in view (UX22).
    await page!.go(`${origin}/atoms/${ids.long}`);
    expect(await page!.until(`(() => { const bar = document.querySelector(".crumbs"); const more = bar?.querySelector(".crumb-more"); const last = bar?.querySelector(".crumb-last"); if (!bar || !more || !last) return false; const box = bar.getBoundingClientRect(); const lr = last.getBoundingClientRect(); return lr.right <= box.right + 1 && lr.left >= box.left; })()`)).toBe(true);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "notes"`)).toBe(true);
    // A row chosen in a column keeps the focus (UX4).
    expect(await clickWhen(page!, `[...document.querySelectorAll(".columns button")].find(b => b.textContent.trim().startsWith("2026"))`, { focus: true })).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${ids.year}" && document.querySelector(".inspector-name")?.textContent === "2026"`)).toBe(true);
    await nextFrames(page!, 2);
    // focus-stayed: column row keeps focus after selection
    expect(await page!.evaluate<string>(`document.activeElement?.closest(".columns") ? document.activeElement.textContent.trim().slice(0, 4) : "elsewhere"`)).toBe("2026");
    // A crumb is a way to its atom; the focus goes to the view's title.
    expect(await page!.press("projects")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${ids.projects}" && document.title === "projects – avioos"`)).toBe(true);
    expect(await page!.until(`document.activeElement?.classList.contains("top-bar-title")`)).toBe(true);
    // Offline: said in a sentence, the address kept, nothing waited on.
    await goOffline(page!);
    try {
      await within(`/atoms/${ids.notes}`);
      expect(await page!.until(`document.querySelector(".banner.failure .banner-text")?.textContent === ${JSON.stringify(SAID["network.failed"])}`)).toBe(true);
      expect(await at()).toBe(`/atoms/${ids.notes}`);
      // The roots asked below the words fail too: said once, by the banner; nothing is left waiting.
      expect(await page!.until(`!document.querySelector(".waiting") && document.querySelector(".column")`)).toBe(true);
      expect(await page!.evaluate<number>(`[...document.querySelectorAll(".main *")].filter(e => e.children.length === 0 && e.textContent === ${JSON.stringify(SAID["network.failed"])}).length`)).toBe(1);
    } finally {
      await goOnline(page!);
    }
    // Back on line, the banner's way to try again shows the address's view.
    expect(await page!.press("Try again")).toBe(true);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "notes" && !document.querySelector(".banner")`)).toBe(true);
  }, 30_000);

  test("UX4 UX5 the way to sign in shows no field it hides; who is signed in, on a slow network, is never shown the way to sign in while Atom is asked", async () => {
    await page!.go(origin);
    await as("guest");
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".sign-in")`)).toBe(true);
    await showPasswordSignIn(page!);
    // The second step's field is not drawn until a second step is asked (A21).
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".sign-in input")].filter(i => i.getClientRects().length > 0).map(i => i.name)`)).toEqual(["name", "password"]);
    // Signed in, each answer 1.5 s away: before Atom says who is signed in, neither the way to sign in nor
    // a view, but that it waits; then Home. Watched from before the page's own scripts run.
    await as("root");
    const { identifier } = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__seen = {}; const mark = name => { if (window.__seen[name] === undefined) window.__seen[name] = performance.now(); };
        const fetched = window.fetch; window.fetch = (...a) => fetched(...a).then(r => { if (String(a[0]).endsWith("/api/v1/me")) mark("me"); return r; });
        const look = () => { if (document.querySelector(".sign-in")) mark("sign"); if (document.querySelector(".main")) mark("view"); if (document.querySelector(".waiting")) mark("waiting"); if (!document.querySelector(".home")) requestAnimationFrame(look); }; requestAnimationFrame(look);`,
    });
    await page!.send("Network.enable");
    await page!.send("Network.emulateNetworkConditions", { offline: false, latency: 1500, downloadThroughput: -1, uploadThroughput: -1 });
    try {
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".home") && window.__seen.view !== undefined`)).toBe(true);
      const seen = await page!.evaluate<Record<string, number>>("window.__seen");
      expect(seen.sign).toBeUndefined();
      expect(seen.waiting).toBeDefined();
      expect(seen.view).toBeGreaterThanOrEqual(seen.me!);
    } finally {
      await goOnline(page!);
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
    // Atom out of reach when asked who is signed in: said, with a way to try again; never the way to sign in.
    await page!.send("Network.setBlockedURLs", { urls: ["*/api/v1/me"] });
    try {
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".banner.failure .banner-text")?.textContent === ${JSON.stringify(SAID["network.failed"])}`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".sign-in") && !document.querySelector(".main")`)).toBe(true);
    } finally {
      await page!.send("Network.setBlockedURLs", { urls: [] });
    }
    expect(await page!.press("Try again")).toBe(true);
    expect(await page!.until(`document.querySelector(".home")`)).toBe(true);
  }, 30_000);

  test("SC3 signing out shows the way to sign in at /, and keeps nothing of the view before for who signs in next", async () => {
    await as("root");
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "notes"`)).toBe(true);
    expect(await signOut(page!)).toBe(true);
    expect(await page!.until(`document.querySelector(".sign-in") && location.pathname === "/"`)).toBe(true);
    // The reader signs in next, in the same tab: the way to notes, which they may not get, is not theirs.
    await as("reader");
    await showPasswordSignIn(page!);
    await page!.evaluate(`(() => {
      const form = document.querySelector(".sign-in form");
      form.querySelector('input[name="name"]').value = ${JSON.stringify(ADMIN.name)};
      form.querySelector('input[name="password"]').value = ${JSON.stringify(ADMIN.password)};
      form.requestSubmit();
    })()`);
    expect(await page!.until(`document.querySelector(".home") && location.pathname === "/"`)).toBe(true);
    await within(`/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".banner")?.textContent === ${JSON.stringify(LINK_GONE)}`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector-name")`)).toBe(true);
  }, 30_000);

  test("SC1 on a wide screen, an app open on an atom keeps its address, is open again after a reload, and back closes it", async () => {
    await as("root");
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "notes"`)).toBe(true);
    await openViewer();
    expect(await at()).toBe(`/atoms/${ids.notes}`);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
    await page!.evaluate("history.back()");
    expect(await page!.until(`!document.querySelector(".app-view") && document.querySelector(".inspector-name")?.textContent === "notes"`)).toBe(true);
    expect(await at()).toBe(`/atoms/${ids.notes}`);
  }, 30_000);

  test("SC1 on a phone, an atom's inspector over what is below it, and an app open on an atom, are steps of the history at its address", async () => {
    await resize(page!, { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
    try {
      await as("root");
      await page!.go(`${origin}/atoms/${ids.year}`);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list button")].some(b => b.textContent.trim().startsWith("notes"))`)).toBe(true);
      // ⓘ / More -> About: the inspector, a step at the same address; back shows what is below it again.
      // MK3: a folder's About is in its More options sheet (UX11).
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("dialog.atom-phone-sheet .atom-menu-label")].some(t => t.textContent.trim() === "Info")`)).toBe(true);
      expect(await page!.press("Info")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "2026"`)).toBe(true);
      expect(await at()).toBe(`/atoms/${ids.year}`);
      const below = `!document.querySelector(".inspector") && [...document.querySelectorAll(".atoms-phone-list button")].some(b => b.textContent.trim().startsWith("notes"))`;
      const about = `document.querySelector(".inspector-name")?.textContent === "2026"`;
      await page!.evaluate("history.back()");
      expect(await page!.until(below)).toBe(true);
      expect(await at()).toBe(`/atoms/${ids.year}`);
      // Forward: the inspector again. The shell's own way back closes it as a step too: forward opens it again.
      await page!.evaluate("history.forward()");
      expect(await page!.until(about)).toBe(true);
      // Over the list of 2026, its way back is 2026's own list.
      expect(await page!.press("Back to 2026")).toBe(true);
      expect(await page!.until(below)).toBe(true);
      expect(await at()).toBe(`/atoms/${ids.year}`);
      await page!.evaluate("history.forward()");
      expect(await page!.until(about)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(below)).toBe(true);
      // UX13: a document an app opens, pressed in Phone list, opens in PhoneRead (or asks consent once for an outside app): a step at the atom's address; back closes it, to the list.
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list button")].some(b => b.textContent.trim().startsWith("memo"))`)).toBe(true);
      expect(await page!.press("memo")).toBe(true);
      await page!.until(`Boolean(document.querySelector(".phone-read iframe.app-frame") || document.querySelector(".explorer-unconsented button") || document.querySelector(".app-view"))`);
      const hasUnconsented = await page!.evaluate<boolean>(`Boolean(document.querySelector(".explorer-unconsented button"))`);
      if (hasUnconsented) {
        expect(await clickWhen(page!, `document.querySelector(".explorer-unconsented button")`)).toBe(true);
        await page!.until(`document.querySelector(".app-view") || document.querySelector(".consent-title")`);
        if (await page!.evaluate<boolean>(`!!document.querySelector(".consent-title")`)) {
          await page!.until(`(() => { const b = [...document.querySelectorAll("dialog[open] .sheet-actions button")].find(x => x.textContent?.trim() === "Allow"); return b && !b.disabled; })()`);
          expect(await page!.press("Allow")).toBe(true);
          expect(await page!.until(`window.__keptOk === true || (window.__keptOk = "wait", fetch("/api/v1/me/apps").then(r => r.json()).then(d => { window.__keptOk = d.consents.length > 0; }), false)`)).toBe(true);
          await page!.evaluate(`delete window.__keptOk`);
        }
        expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
        expect(await at()).toBe(`/atoms/${ids.memo}`);
        await page!.evaluate("history.back()");
        expect(await page!.until(`document.querySelector(".phone-read") || (${below})`)).toBe(true);
        if (await page!.evaluate<boolean>(`!!document.querySelector(".phone-read")`)) await page!.evaluate("history.back()");
        expect(await page!.until(below)).toBe(true);
        expect(await at()).toBe(`/atoms/${ids.year}`);
        // Now consented: pressing memo opens straight into PhoneRead with the embedded app frame.
        expect(await page!.press("memo")).toBe(true);
      }
      expect(await page!.until(`document.querySelector(".phone-read") && document.querySelector("iframe.app-frame")`)).toBe(true);
      expect(await at()).toBe(`/atoms/${ids.year}`);
      expect(await page!.evaluate<string>("document.title")).toBe("memo – avioos");
      await page!.evaluate("history.back()");
      expect(await page!.until(below)).toBe(true);
      expect(await at()).toBe(`/atoms/${ids.year}`);
      // Forward: PhoneRead again. Its way back, named for the list, closes it as a step: forward opens it again.
      await page!.evaluate("history.forward()");
      expect(await page!.until(`document.querySelector(".phone-read") && document.querySelector("iframe.app-frame")`)).toBe(true);
      expect(await page!.press("Back to 2026")).toBe(true);
      expect(await page!.until(below)).toBe(true);
      await page!.evaluate("history.forward()");
      expect(await page!.until(`document.querySelector(".phone-read") && document.querySelector("iframe.app-frame")`)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(below)).toBe(true);
      // A folder's way back, at the top left, goes up a level, as the browser's back would: the history grows by nothing.
      expect(await page!.press("many")).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${ids.many}" && document.querySelector(".main .top-bar-title")?.textContent?.trim() === "many"`)).toBe(true);
      const length = await page!.evaluate<number>("history.length");
      expect(await page!.press("Back to 2026")).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${ids.year}"`)).toBe(true);
      expect(await page!.evaluate<number>("history.length")).toBe(length);
      await page!.evaluate("history.forward()");
      expect(await page!.until(`location.pathname === "/atoms/${ids.many}"`)).toBe(true);
      // It took the step back: 2026's own step is there, and the browser's back from it leaves 2026.
      await page!.evaluate("history.back()");
      expect(await page!.until(`location.pathname === "/atoms/${ids.year}"`)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(`location.pathname !== "/atoms/${ids.year}"`)).toBe(true);
      // UX5: back to a long list shows it where it was scrolled.
      await page!.go(`${origin}/atoms/${ids.many}`);
      expect(await page!.until(`document.querySelectorAll(".atoms-phone-list .phone-atom-row").length >= 10`)).toBe(true);
      await page!.evaluate("window.scrollTo(0, 700)");
      expect(await page!.until("Math.abs(window.scrollY - 700) < 2")).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list button")].some(b => b.textContent.trim().startsWith("item 15"))`)).toBe(true);
      expect(await page!.press("item 15")).toBe(true);
      expect(await page!.until(`document.querySelector(".phone-read") && (document.querySelector("iframe.app-frame") || document.querySelector(".explorer-unconsented"))`)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(`Math.abs(window.scrollY - 700) < 2 && document.querySelector(".atoms-phone-list .phone-atom-row")`)).toBe(true);
      // And back from the inspector asked over it (More -> About).
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("dialog.atom-phone-sheet .atom-menu-label")].some(t => t.textContent.trim() === "Info")`)).toBe(true);
      expect(await page!.press("Info")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "many"`)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(`Math.abs(window.scrollY - 700) < 2 && !document.querySelector(".inspector")`)).toBe(true);
      // You is a place of a phone.
      await page!.go(`${origin}/you`);
      expect(await page!.until(`document.querySelector(".you") && location.pathname === "/you"`)).toBe(true);
    } finally {
      await resize(page!, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 30_000);

  test("UX4 a trusted Tab while a late view chunk loads keeps focus where the person moved it; without Tab the title gets it", async () => {
    let holdSites = false;
    let sitesHeld = false;
    let releaseSites: (() => void) | null = null;
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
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
        if (holdSites && body.includes("sites-list-pane")) {
          holdSites = false;
          sitesHeld = true;
          await new Promise<void>(r => { releaseSites = r; });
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
    const p = await openChrome(chrome!);
    try {
      await p.send("Network.enable");
      await p.send("Network.setCacheDisabled", { cacheDisabled: true });
      await resize(p, { width: 1280, height: 800, mobile: false }, `innerHeight === 800`);
      await p.go(`${proxyOrigin}/`);
      if (!(await p.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        expect(await p.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
        if (await p.evaluate<boolean>(`document.querySelector(".sign-in") !== null`)) {
          await showPasswordSignIn(p);
          await p.evaluate(`(() => {
            const set = (el, v) => {
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
              el.dispatchEvent(new Event("input", { bubbles: true }));
            };
            set(document.querySelector('.sign-in input[name="name"]'), ${JSON.stringify(ADMIN.name)});
            set(document.querySelector('.sign-in input[name="password"]'), ${JSON.stringify(ADMIN.password)});
            document.querySelector('.sign-in button[type="submit"]').click();
          })()`);
          expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
        }
      }

      // Case 1: Hold lazy Sites chunk, click Sites, press real trusted Tab, release chunk -> focus must stay where Tab moved it.
      holdSites = true;
      expect(await clickWhen(p, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Sites")`)).toBe(true);
      expect(await p.until(`location.pathname === "/sites"`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !sitesHeld; ) {
        // timer-wait: wait for proxy to hold the lazy sites chunk
        await Bun.sleep(15);
      }
      expect(sitesHeld).toBe(true);
      await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await nextFrames(p, 2);
      const afterTab = await p.evaluate<{ tag: string; text: string; isTitle: boolean }>(`(() => {
        const el = document.activeElement;
        return { tag: el?.tagName ?? "", text: (el?.textContent ?? "").trim(), isTitle: el?.tagName === "H1" };
      })()`);
      expect(afterTab.tag).not.toBe("BODY");
      expect(afterTab.isTitle).toBe(false);
      (releaseSites as (() => void) | null)?.();
      releaseSites = null;
      expect(await p.until(`document.querySelector(".sites-list-pane, .main h1") !== null && !document.querySelector(".main .waiting")`)).toBe(true);
      await nextFrames(p, 4);
      const afterRelease = await p.evaluate<{ tag: string; text: string; isTitle: boolean }>(`(() => {
        const el = document.activeElement;
        return { tag: el?.tagName ?? "", text: (el?.textContent ?? "").trim(), isTitle: el?.tagName === "H1" };
      })()`);
      expect(afterRelease.isTitle).toBe(false);
      expect(afterRelease.tag).toBe(afterTab.tag);
      expect(afterRelease.text).toBe(afterTab.text);

      // Case 2: Fresh load of Home -> hold lazy Sites chunk -> click Sites WITHOUT Tab -> release -> title gets focus as today.
      sitesHeld = false;
      await p.go(`${proxyOrigin}/`);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      holdSites = true;
      expect(await clickWhen(p, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Sites")`)).toBe(true);
      expect(await p.until(`location.pathname === "/sites"`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !sitesHeld; ) {
        // timer-wait: wait for proxy to hold the lazy sites chunk
        await Bun.sleep(15);
      }
      expect(sitesHeld).toBe(true);
      (releaseSites as (() => void) | null)?.();
      releaseSites = null;
      expect(await p.until(`document.querySelector(".sites-list-pane, .main h1") !== null && !document.querySelector(".main .waiting")`)).toBe(true);
      expect(await p.until(`document.activeElement?.tagName === "H1"`)).toBe(true);

      // Case 3: Fresh load -> hold lazy Sites chunk -> click Sites -> trusted touch/tap on empty space -> release -> title STILL gets focus.
      sitesHeld = false;
      await p.go(`${proxyOrigin}/`);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      holdSites = true;
      expect(await clickWhen(p, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Sites")`)).toBe(true);
      expect(await p.until(`location.pathname === "/sites"`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !sitesHeld; ) {
        // timer-wait: wait for proxy to hold the lazy sites chunk
        await Bun.sleep(15);
      }
      expect(sitesHeld).toBe(true);
      // mouse-at: empty space at bottom-center of main pane during held load; tapping empty ground must move no focus
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 900, y: 700, button: "left", clickCount: 1 });
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 900, y: 700, button: "left", clickCount: 1 });
      await nextFrames(p, 2);
      (releaseSites as (() => void) | null)?.();
      releaseSites = null;
      expect(await p.until(`document.querySelector(".sites-list-pane, .main h1") !== null && !document.querySelector(".main .waiting")`)).toBe(true);
      expect(await p.until(`document.activeElement?.tagName === "H1"`)).toBe(true);

      // Case 4: Fresh load -> hold lazy Sites chunk -> click Sites -> trusted press on another control (.side-toggle) -> release -> focus STAYS there.
      sitesHeld = false;
      await p.go(`${proxyOrigin}/`);
      expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      holdSites = true;
      expect(await clickWhen(p, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Sites")`)).toBe(true);
      expect(await p.until(`location.pathname === "/sites"`)).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && !sitesHeld; ) {
        // timer-wait: wait for proxy to hold the lazy sites chunk
        await Bun.sleep(15);
      }
      expect(sitesHeld).toBe(true);
      const togglePt = await p.evaluate<{ x: number; y: number }>(`(() => {
        const r = document.querySelector(".side-toggle").getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      // mouse-at: static .side-toggle button measured while sidebar sits at rest during held Sites load
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: togglePt.x, y: togglePt.y, button: "left", clickCount: 1 });
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: togglePt.x, y: togglePt.y, button: "left", clickCount: 1 });
      await nextFrames(p, 2);
      expect(await p.until(`document.activeElement?.classList.contains("side-toggle") === true`)).toBe(true);
      (releaseSites as (() => void) | null)?.();
      releaseSites = null;
      expect(await p.until(`document.querySelector(".sites-list-pane, .main h1") !== null && !document.querySelector(".main .waiting")`)).toBe(true);
      await nextFrames(p, 4);
      const stayedOnToggle = await p.evaluate<boolean>(`document.activeElement?.classList.contains("side-toggle") === true`);
      expect(stayedOnToggle).toBe(true);
      // Restore expanded sidebar so later tests aren't affected.
      await p.evaluate(`document.querySelector(".side-toggle")?.click()`);
    } finally {
      (releaseSites as (() => void) | null)?.();
      await p.close();
      proxy.stop(true);
    }
  }, 60_000);
});

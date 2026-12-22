// UX12 to UX19 (the-shell-for-people.md): Home holds what a person comes back for, empty views
// are designed, one heading for a group, and the dark is designed; where Atoms is a stack a
// document is opened at itself, the inspector says the time in full and shows the source when
// asked, and moving through a stack is seen. In a Chrome with no window, with the store's clock
// set by the test. In CI the browser must be there; elsewhere, without one, the test is skipped.

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX12: CI has no Chrome to check the shell with");
const log: Log = { info: () => {}, error: () => {} };
const ENTRY = "dist/app/esm/index.js";
const MODULE = "export function createApp({ container }) { return { run(props) { container.textContent = props.atom.id; return { dispose() {} }; } }; }\n";

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
let rootId: Id;
const ids: Record<string, Id> = {};

const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const who = /(?:^|; )as=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  if (who !== undefined && ids[who] !== undefined) return { user: ids[who]!, how: "session", session: `${who}-session` };
  return { user: rootId, how: "session", session: "a-session" };
};

async function ask(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const raw = body instanceof Uint8Array;
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, "x-test-as": (await atom!.kernel.byUrn("user/root"))!.id };
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom!.port}${path}`, { method, headers, body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

/** A user made by a request, with a directory (A48). */
const user = async (name: string): Promise<Id> => (await ask("POST", "/api/v1/atoms", { parent_id: (await atom!.kernel.byUrn("users"))!.id, doc: { name, type: "atom.user" } })).body.id;
const directoryOf = async (who: Id): Promise<Id> => (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, who))!.id;
/** Makes `doc` under `parent` as if at `when`. */
async function at(when: Date, parent: Id, name: string, type = "atom"): Promise<Id> {
  setSystemTime(when);
  try {
    return (await atom!.kernel.create({ parent_id: parent, doc: { name, type } })).id;
  } finally {
    setSystemTime();
  }
}
const hour = (n: number) => new Date(2026, 5, 10, n, 0, 0);

/** An app published and let by the root, with an icon or none. */
async function app(name: string, icon?: string, scope = "@ux12"): Promise<void> {
  // An icon that is there and is no picture: the browser cannot draw it.
  const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }, ...(icon ? [{ path: `package/${icon}`, content: "not a picture" }] : [])]);
  expect((await ask("PUT", `/api/v1/registry/${scope}/${name}/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  const said = { entry: ENTRY, opens: ["atom.folder", "atom"], asks: ["atom.get"], ...(icon ? { icon } : {}) };
  expect((await ask("PUT", `/api/v1/registry/${scope}/${name}/1.0.0`, { kind: "fnet.flow", doc: { app: said }, files: { build: sent.digest } })).status).toBe(201);
  expect((await ask("PUT", `/api/v1/registry/${scope}/${name}/1.0.0/app`, { app: true, opens: ["atom.folder", "atom"], grants: ["atom.get"] })).status).toBe(200);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: tested, builtinApps: [] });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;
  rootId = (await kernel.byUrn("user/root"))!.id;
  // Ada: eight documents changed at hours that do not follow their names, a folder changed last, and
  // one she may not get changed later still.
  ids.ada = await user("ada@atom.test");
  const mine = await directoryOf(ids.ada);
  const hours: [string, number][] = [["alpha", 3], ["bravo", 9], ["charlie", 1], ["delta", 7], ["echo", 5], ["foxtrot", 8], ["golf", 2], ["hotel", 7]];
  for (const [name, h] of hours) ids[name] = await at(hour(h), mine, name);
  ids.folder = await at(hour(11), mine, "a folder", "atom.folder");
  ids.closed = await at(hour(12), mine, "closed");
  // "closed" has a list of its own: the root owns it, and ada may only list it (W7: no time is said of it).
  const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: ids.closed, type: "atom.rbac" } });
  await kernel.create({ parent_id: list.id, doc: { name: rootId, type: "atom.rbac.user", role_id: (await kernel.byUrn("role/owner"))!.id } });
  const lister = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "lister", type: "atom.role" } });
  await kernel.create({ parent_id: lister.id, doc: { name: (await kernel.byUrn("permission/atom.list"))!.id, type: "atom.role.permission" } });
  await kernel.create({ parent_id: list.id, doc: { name: ids.ada, type: "atom.rbac.user", role_id: lister.id } });
  // Mixed: three documents and four folders.
  ids.mixed = await user("mixed@atom.test");
  const mixedDir = await directoryOf(ids.mixed);
  for (const [name, h] of [["one", 1], ["two", 2], ["three", 3]] as const) await at(hour(h), mixedDir, name);
  for (const name of ["F1", "F2", "F3", "F4"]) await at(hour(9), mixedDir, name, "atom.folder");
  // Many: 120 documents; the six changed last lie past the first page (H15: 100 by name).
  ids.many = await user("many@atom.test");
  const many = await directoryOf(ids.many);
  for (let i = 0; i < 120; i++) await at(hour(i >= 100 ? 20 : 1), many, `n${String(i).padStart(3, "0")}`);
  // Folders only; nothing; no directory.
  ids.folders = await user("folders@atom.test");
  const foldersDir = await directoryOf(ids.folders);
  for (const name of ["Work", "Recipes", "Photos"]) await kernel.create({ parent_id: foldersDir, doc: { name, type: "atom.folder" } });
  ids.fresh = await user("fresh@atom.test");
  ids.nodir = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "nodir@atom.test", type: "atom.user" } })).id;
  // An empty folder of ada's, for the empty views.
  ids.empty = (await kernel.create({ parent_id: mine, doc: { name: "empty", type: "atom.folder" } })).id;
  // Two apps: one with no icon, one whose icon does not load.
  await app("viewer");
  await app("editor", "dist/app/esm/broken.svg");
  page = await openChrome(chrome);
  await page.send("Emulation.setTimezoneOverride", { timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone });
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

const as = (who: string) => page!.evaluate(who === "root" ? `document.cookie = "as=; max-age=0; path=/"` : `document.cookie = "as=${who}; path=/"`);
const size = (width: number, height: number, mobile: boolean) => page!.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
const scheme = (value: "light" | "dark") => page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
const visit = async (who: string, path: string) => {
  await page!.go(origin);
  await as(who);
  await page!.go(`${origin}${path}`);
};
const mineRows = () => page!.evaluate<string[]>(`[...document.querySelectorAll(".home .inset .row-title")].map(t => t.textContent)`);

describe.skipIf(chrome === null)("the shell's second reading (UX12, UX15, UX16, UX19)", () => {
  test("UX12 Home: its title from the name, the view's h1, no top bar above it, taking the focus; In My Atoms, of the first page, documents changed last then folders, never one not got, in an inset group; See all only where there is more", async () => {
    await size(1280, 800, false);
    await visit("ada", "/");
    expect(await page!.until(`document.querySelector(".home-title")?.textContent === "ada’s avioos"`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".home-title").tagName`)).toBe("H1");
    // On a wide screen no top bar above Home's title.
    expect(await page!.evaluate<boolean>(`!document.querySelector(".main .top-bar")`)).toBe(true);
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 6`)).toBe(true);
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(h => h.textContent)`)).toEqual(["In My Atoms", "Apps"]);
    // The one ada may list and not get is listed to her without its time: not among them.
    const listed = (await page!.evaluate<{ name: string; updated_at?: string }[]>(`fetch("/api/v1/atoms/${await directoryOf(ids.ada!)}/children").then(r => r.json()).then(d => d.atoms)`)).find(a => a.name === "closed");
    expect(listed?.name).toBe("closed");
    expect(listed?.updated_at).toBeUndefined();
    expect(await mineRows()).toEqual(["bravo", "foxtrot", "delta", "hotel", "echo", "alpha"]);
    // Each a row as UX10 draws it, with its time; in an inset group of the pane's colour and radius.
    expect(await page!.evaluate<number>(`document.querySelectorAll(".home .inset .row .row-detail").length`)).toBe(6);
    const inset = await page!.evaluate<string[]>(`(() => { const i = getComputedStyle(document.querySelector(".home .inset")); const p = document.createElement("span"); p.style.background = "var(--pane)"; p.style.borderRadius = "var(--radius)"; document.body.append(p); const t = getComputedStyle(p); const r = [i.backgroundColor, i.borderTopLeftRadius, t.backgroundColor, t.borderTopLeftRadius]; p.remove(); return r; })()`);
    expect([inset[0], inset[1]]).toEqual([inset[2], inset[3]]);
    // Its list labelled by its heading.
    expect(await page!.evaluate<boolean>(`document.querySelector(".home ul.inset").getAttribute("aria-labelledby") === document.querySelector(".home .section-heading").id`)).toBe(true);
    // A row: where Atoms opens it, a step of the history.
    const length = await page!.evaluate<number>("history.length");
    expect(await page!.press("bravo")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${ids.bravo}"`)).toBe(true);
    expect(await page!.evaluate<number>("history.length")).toBe(length + 1);
    // Back to Home by its place: its title takes the focus.
    expect(await page!.press("Home")).toBe(true);
    expect(await page!.until(`document.activeElement?.classList.contains("home-title")`)).toBe(true);
    // See all, where My Atoms holds more than Home shows: one's own directory, written /atoms where My Atoms is all.
    expect(await page!.until(`document.querySelector(".section-action")?.textContent === "See all"`)).toBe(true);
    expect(await page!.press("See all")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".crumbs")?.textContent === "My Atoms"`)).toBe(true);
    // Past the first page: not among them; and for an administrator's first level, See all goes to the directory itself.
    await visit("many", "/");
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 6`)).toBe(true);
    expect((await mineRows()).every(name => Number(name.slice(1)) < 100)).toBe(true);
    const rootsOwn = (await atom!.kernel.byUrn("userdir/root"))!.id;
    for (let i = 0; i < 7; i++) await atom!.kernel.create({ parent_id: rootsOwn, doc: { name: `root note ${i}`, type: "atom" } });
    await visit("root", "/");
    // SH4, FL2: Home never eagerly fetches /api/v1/me/prefs (stays within the 4-request Home budget).
    expect(await page!.evaluate<boolean>(`performance.getEntriesByType("resource").some(e => e.name.includes("/api/v1/me/prefs"))`)).toBe(false);
    expect(await page!.until(`document.querySelector(".section-action")?.textContent === "See all"`)).toBe(true);
    expect(await page!.press("See all")).toBe(true);
    // FL2: with System hidden by default, My Atoms is all root sees in Atoms so See all lands at /atoms.
    expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".crumbs")?.textContent === "My Atoms"`)).toBe(true);
    // Documents first, then folders where fewer than six are not.
    await visit("mixed", "/");
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 6`)).toBe(true);
    expect(await mineRows()).toEqual(["three", "two", "one", "F1", "F2", "F3"]);
    // Only folders: in the store's order, and no See all (no more than shown).
    await visit("folders", "/");
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 3`)).toBe(true);
    expect(await mineRows()).toEqual(["Photos", "Recipes", "Work"]);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".section-action")`)).toBe(true);
    // Nothing: its line; no apps: its line (UX15).
    await visit("fresh", "/");
    expect(await page!.until(`[...document.querySelectorAll(".home .empty")].some(e => e.textContent === "Nothing is in My Atoms yet.")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".home .empty")].some(e => e.textContent === "No apps yet. Apps your administrator adds will be here.")`)).toBe(true);
    // No directory: no such part.
    await visit("nodir", "/");
    expect(await page!.until(`document.querySelector(".home-title") && !document.querySelector(".waiting")`)).toBe(true);
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(h => h.textContent)`)).toEqual(["Apps"]);
  }, 60_000);

  test("UX12 on a phone the top bar has no title above Home's; an app with no icon, or one that does not load, shows its capital letter on the tile's tint; an app pressed says what to do next", async () => {
    await size(390, 844, true);
    try {
      await visit("root", "/");
      expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
      // On a phone a quiet top bar, with no title, until something scrolls under it.
      expect(await page!.evaluate<boolean>(`!!document.querySelector(".main .top-bar.quiet") && !document.querySelector(".main .top-bar-title")`)).toBe(true);
      // The apps are listed to who may get their entries (SH7): the root.
      expect(await page!.until(`document.querySelectorAll(".app .tile.letter").length === 2`)).toBe(true);
      const tiles = await page!.evaluate<{ name: string; letter: string; ground: string; ink: string }[]>(`[...document.querySelectorAll(".app")].map(a => { const t = a.querySelector(".tile.letter"); const s = getComputedStyle(t); return { name: a.querySelector(".app-name").textContent, letter: t.textContent, ground: s.backgroundColor, ink: s.color }; })`);
      const tokens = await page!.evaluate<{ tile: string; on: string }>(`(() => { const p = document.createElement("span"); p.style.background = "var(--tile)"; p.style.color = "var(--on-tile)"; document.body.append(p); const s = getComputedStyle(p); const r = { tile: s.backgroundColor, on: s.color }; p.remove(); return r; })()`);
      expect(tiles.map(t => [t.name, t.letter])).toEqual([
        ["Editor", "E"],
        ["Viewer", "V"],
      ]);
      expect(tiles.every(t => t.ground === tokens.tile && t.ink === tokens.on)).toBe(true);
      // An app pressed: a sheet titled with its name, saying what to do next, its button and Cancel.
      expect(await page!.press("Viewer")).toBe(true);
      expect(await page!.until(`document.querySelector(".sheet .sheet-title")?.textContent === "Viewer"`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".sheet .app-next").textContent`)).toBe("Choose an atom in Atoms, then Open in Viewer.");
      expect(await page!.press("Cancel")).toBe(true);
      expect(await page!.until(`!document.querySelector(".sheet")`)).toBe(true);
      expect(await page!.press("Viewer")).toBe(true);
      expect(await page!.until(`document.querySelector(".sheet")`)).toBe(true);
      expect(await page!.press("Go to My Atoms")).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms" && !document.querySelector(".sheet")`)).toBe(true);
    } finally {
      await size(1280, 800, false);
    }
  }, 60_000);

  test("UX15 a whole view with nothing in it shows its sign, title and words; My Atoms alone and empty across the columns", async () => {
    await size(1280, 800, false);
    await visit("fresh", "/atoms");
    expect(await page!.until(`document.querySelector(".column.whole .empty-view .empty-title")?.textContent === "My Atoms is empty"`)).toBe(true);
    const box = await page!.evaluate<{ view: number; columns: number; sign: boolean }>(`(() => { const v = document.querySelector(".empty-view").getBoundingClientRect(); const c = document.querySelector(".columns").getBoundingClientRect(); return { view: Math.round(v.width), columns: Math.round(c.width), sign: !!document.querySelector(".empty-view .empty-sign svg") }; })()`);
    expect(box.sign).toBe(true);
    expect(box.view).toBeGreaterThan(box.columns / 2);
    // Each whole view, where Atoms is a stack: its sign at --icon-large in the quieter colour, centred, its words quiet.
    await size(390, 844, true);
    try {
      const look = `(() => { const v = document.querySelector(".empty-view"); const sign = v.querySelector(".empty-sign svg"); const p = document.createElement("span"); p.style.width = "var(--icon-large)"; p.style.color = "var(--soft)"; document.body.append(p); const t = getComputedStyle(p); const ref = [t.width, t.color]; p.remove(); const s = getComputedStyle(sign); const words = v.querySelector(".empty-sentence"); return { sign: [s.width, s.color], ref, centred: getComputedStyle(v).alignItems === "center" && getComputedStyle(v).textAlign === "center", quiet: words ? getComputedStyle(words).color === ref[1] : null }; })()`;
      for (const [who, path, title] of [
        ["fresh", "/atoms", "My Atoms is empty"],
        ["nodir", "/atoms", "No atoms yet"],
        ["ada", `/atoms/${ids.empty}`, "This folder is empty"],
        ["ada", "/sites", "No sites"],
      ] as const) {
        await visit(who, path);
        expect([title, await page!.until(`document.querySelector(".empty-view .empty-title")?.textContent === ${JSON.stringify(title)}`)]).toEqual([title, true]);
        const seen = await page!.evaluate<{ sign: string[]; ref: string[]; centred: boolean; quiet: boolean | null }>(look);
        expect([title, seen.sign]).toEqual([title, seen.ref]);
        expect([title, seen.centred]).toEqual([title, true]);
        if (seen.quiet !== null) expect([title, seen.quiet]).toEqual([title, true]);
      }
    } finally {
      await size(1280, 800, false);
    }
  }, 60_000);


  test("UX16 one heading for a group: Atoms' System, Home's parts and ⌘K's groups drawn alike, each the label of its list; no view styles a group's heading of its own", async () => {
    await size(1280, 800, false);
    const styleOf = `(h => { const s = getComputedStyle(h); return [s.fontSize, s.fontWeight, s.color, s.letterSpacing, s.textTransform].join(" "); })`;
    await visit("root", "/atoms");
    // FL2: System is hidden by default; toggle it on via More to verify UX16's System Section heading.
    expect(await page!.until(`document.querySelector(".top-bar [aria-label='More']") !== null`)).toBe(true);
    expect(await page!.press("More")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll("dialog .row-title")].some(t => t.textContent === "Show system atoms")`)).toBe(true);
    expect(await page!.press("Show system atoms")).toBe(true);
    expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
    const system = await page!.evaluate<string>(`${styleOf}(document.querySelector(".first-level .section-heading"))`);
    expect(await page!.evaluate<boolean>(`(() => { const h = document.querySelector(".first-level .section-heading"); return document.querySelector(\`[aria-labelledby="\${h.id}"] ul, ul[aria-labelledby="\${h.id}"]\`) !== null; })()`)).toBe(true);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelectorAll(".home .section-heading").length === 2`)).toBe(true);
    const home = await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(${styleOf})`);
    expect(home).toEqual([system, system]);
    // Its style: --text-small, weight 600, --soft, no letter spacing, no capitals.
    const want = await page!.evaluate<string>(`(() => { const p = document.createElement("span"); p.style.fontSize = "var(--text-small)"; p.style.fontWeight = "600"; p.style.color = "var(--soft)"; document.body.append(p); const s = getComputedStyle(p); const r = [s.fontSize, s.fontWeight, s.color, "normal", "none"].join(" "); p.remove(); return r; })()`);
    expect(system).toBe(want);
    // Home's lists labelled by their headings.
    expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".home .section")].every(s => s.getAttribute("aria-labelledby") === s.querySelector(".section-heading").id)`)).toBe(true);
    // ⌘K's groups: a group of options in its one listbox, drawn alike.
    // ⌘K on macOS, Ctrl K elsewhere (SC6): one of the two opens it.
    await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); if (!document.querySelector(".find-box")) dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
    expect(await page!.until(`document.querySelector(".find-box input")`)).toBe(true);
    await page!.evaluate(`(() => { const i = document.querySelector(".find-box input"); i.value = "a"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    expect(await page!.until(`document.querySelector('[role="listbox"] [role="group"] .section-heading')`)).toBe(true);
    const find = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="listbox"] [role="group"] .section-heading')].map(${styleOf})`);
    expect(new Set(find)).toEqual(new Set([system]));
    expect(await page!.evaluate<boolean>(`[...document.querySelectorAll('[role="listbox"] [role="group"]')].every(g => g.getAttribute("aria-labelledby") === g.querySelector(".section-heading").id)`)).toBe(true);
    // No stylesheet of a view keeps a rule for a group's heading.
    const views = join(import.meta.dir, "..", "shell", "views");
    const kept = readdirSync(views).filter(file => file.endsWith(".css") && /\.(list-heading|section-title|find-group-label|section-heading)\b/.test(readFileSync(join(views, file), "utf8")));
    expect(kept).toEqual([]);
  }, 60_000);

  test("UX19 the avatar is the same quiet monogram in the light and the dark", async () => {
    await size(1280, 800, false);
    for (const value of ["light", "dark"] as const) {
      await scheme(value);
      await visit("ada", "/");
      expect(await page!.until(`document.querySelector(".avatar")`)).toBe(true);
      const [avatar, tokens] = await page!.evaluate<[string[], string[]]>(`(() => { const a = getComputedStyle(document.querySelector(".avatar")); const p = document.createElement("span"); p.style.background = "var(--monogram)"; p.style.color = "var(--on-monogram)"; document.body.append(p); const s = getComputedStyle(p); const r = [[a.backgroundColor, a.color], [s.backgroundColor, s.color]]; p.remove(); return r; })()`);
      expect([value, avatar]).toEqual([value, tokens]);
    }
    await scheme("light");
  }, 60_000);
});

/** UX18: counts the view transitions a page starts, with the move each said and the animations it drew. */
const WATCH_MOVES = `(() => {
  window.__moves = [];
  window.__drawn = [];
  window.__before = [];
  window.__bars = [];
  const start = document.startViewTransition.bind(document);
  document.startViewTransition = change => {
    // What slides away is the view as it was before the press: the title the browser draws first.
    const before = document.querySelector(".main .top-bar-title")?.textContent;
    const moving = start(change);
    window.__before = [...(window.__before ?? []), before];
    // The bars are pictured apart from the view, so that they do not slide with it.
    window.__bars = [...(window.__bars ?? []), [".tab-bar", ".side-bar"].map(bar => document.querySelector(bar)).filter(Boolean).map(bar => getComputedStyle(bar).viewTransitionName)];
    const move = document.documentElement.dataset.move;
    window.__moves.push(move);
    moving.ready.then(() => window.__drawn.push({ move, all: document.getAnimations().map(a => ({ on: a.effect.pseudoElement, name: a.animationName, ms: a.effect.getTiming().duration, from: a.effect.getKeyframes()[0]?.transform ?? null })) }), () => {});
    return moving;
  };
})()`;

const consented = async () => {
  await page!.until(`document.querySelector(".app-view") || document.querySelector(".consent-actions")`);
  if (await page!.evaluate<boolean>(`!!document.querySelector(".consent-actions")`)) expect(await page!.press("Allow")).toBe(true);
  expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
};
const language = async (accept: string) => page!.send("Emulation.setUserAgentOverride", { userAgent: await page!.evaluate<string>("navigator.userAgent"), acceptLanguage: accept });
const rows = (where: string) => page!.evaluate<string[]>(`[...document.querySelectorAll("${where} .row-title")].map(t => t.textContent)`);
const info = () => page!.evaluate<string[][]>(`[...document.querySelectorAll(".inspector .fields.info .field-row")].map(f => [f.querySelector("dt").textContent, f.querySelector("dd").textContent])`);

describe.skipIf(chrome === null)("the shell's second reading, part B (UX13, UX14, UX17, UX18)", () => {
  beforeAll(async () => {
    const kernel = atom!.kernel;
    // Bee's atoms, seen by the root, to whom the apps are listed (SH7). "atom.note" no app opens.
    ids.bee = await user("bee@atom.test");
    const place = (ids.place = await directoryOf(ids.bee));
    const make = async (parent: Id, name: string, type = "atom.note", more: Record<string, unknown> = {}) => (await kernel.create({ parent_id: parent, doc: { name, type, ...more } })).id;
    ids.memo = await make(place, "memo", "atom");
    ids.sub = await make(place, "sub", "atom.folder");
    await make(ids.sub, "deep");
    ids.letter = await make(place, "letter");
    for (const name of ["page 1", "page 2"]) await make(ids.letter, name);
    ids.single = await make(place, "single");
    await make(ids.single, "only");
    ids.hundred = await make(place, "hundred");
    for (let i = 0; i < 101; i++) await make(ids.hundred, `h${String(i).padStart(3, "0")}`);
    ids.none = await make(place, "none");
    ids.long = await make(place, "A name long enough that the top bar of a phone, or of a tablet beside the rail (UX21), cuts it short, well over a hundred characters");
    ids.fields = await make(place, "fields", "atom", { updated_by: "ada", pageCount: 3, url: "https://example.test/a", done: true, due: "2027-03-02", summary: "A value long enough that it cannot sit beside its name on one line of a phone", URLPath: "/a", line2Text: "x", jsonUri: "y", htmlApi: "z", draft: false, sent: "2027-03-02T12:00:00Z" });
    setSystemTime(new Date(2026, 5, 10, 23, 20));
    try {
      ids.june = await make(place, "june");
    } finally {
      setSystemTime();
    }
    // A document of 3,000 fields, each too long to sit beside its name on a phone.
    const heavy: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) heavy[`f${i}`] = `${"x".repeat(40)} ${"y".repeat(40)}`;
    ids.heavy = await make(place, "heavy", "atom.note", heavy);
    // A second app named "viewer", of another scope.
    await app("viewer", undefined, "@ux17");
  }, 60_000);

  test("UX13 where Atoms is a stack, a document an app opens opens in it, its band's ⓘ the inspector as a step; one no app opens is its inspector, Inside a step to its list; the heading drawn only where the top bar cuts the name", async () => {
    const sizes: [number, number][] = [
      [390, 844],
      [820, 1180],
    ];
    try {
      for (const [width, height] of sizes) {
        await size(width, height, true);
        await visit("root", `/atoms/${ids.place}`);
        expect(await page!.until(`[...document.querySelectorAll(".atoms-stack .row-title")].some(t => t.textContent === "memo")`)).toBe(true);
        const listTitle = await page!.evaluate<string>(`document.querySelector(".main .top-bar-title").textContent`);
        // A document no app opens, pressed: its inspector.
        expect(await page!.press("letter")).toBe(true);
        expect(await page!.until(`location.pathname === "/atoms/${ids.letter}" && document.querySelector(".inspector-name")?.textContent === "letter"`)).toBe(true);
        expect(await page!.evaluate<boolean>(`!document.querySelector(".app-view")`)).toBe(true);
        await page!.evaluate("history.back()");
        expect(await page!.until(`[...document.querySelectorAll(".atoms-stack .row-title")].some(t => t.textContent === "memo")`)).toBe(true);
        // Pressed: answered at once, the row marked; where the app is slow to be known, a spinner at its end.
        await page!.evaluate(`(() => { const fetched = window.fetch; window.fetch = (url, ...rest) => String(url).includes("/api/v1/apps?for=") ? new Promise(r => setTimeout(r, 400)).then(() => fetched(url, ...rest)) : fetched(url, ...rest); })()`);
        expect(await page!.press("memo")).toBe(true);
        expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".atoms-stack .row.on .row-title")].some(t => t.textContent === "memo")`)).toBe(true);
        expect(await page!.until(`document.querySelector(".atoms-stack .row.on[aria-busy=true] .spinner")`)).toBe(true);
        // Its first app, the frame drawn, at the atom's address; the band's way back named for the list, with a consent asked or none.
        await consented();
        expect(await page!.evaluate<string>("location.pathname")).toBe(`/atoms/${ids.memo}`);
        expect(await page!.until(`document.querySelector(".app-view .back")?.getAttribute("aria-label") === ${JSON.stringify(`Back to ${listTitle}`)}`)).toBe(true);
        // The first app of SH12's order, of those the API lists for it.
        const first = await page!.evaluate<{ scope: string; version: string }>(`fetch("/api/v1/apps?for=${ids.memo}").then(r => r.json()).then(d => d.apps[0])`);
        expect(await page!.evaluate<string>(`document.querySelector(".app-view .band-note").textContent`)).toStartWith(`${first.scope} ${first.version} `);
        // The band's ⓘ: the inspector, a step at the same address; its way back, the app.
        const length = await page!.evaluate<number>("history.length");
        const band = await page!.evaluate<string>(`document.querySelector(".app-view .band-title").textContent`);
        expect(await page!.press("About memo")).toBe(true);
        expect(await page!.until(`!document.querySelector(".app-view") && document.querySelector(".inspector-name")?.textContent === "memo"`)).toBe(true);
        expect(await page!.evaluate<number>("history.length")).toBe(length + 1);
        expect(await page!.evaluate<string>("location.pathname")).toBe(`/atoms/${ids.memo}`);
        expect(await page!.evaluate<string>(`document.querySelector(".main .back").getAttribute("aria-label")`)).toBe(`Back to ${band}`);
        expect(await page!.press(`Back to ${band}`)).toBe(true);
        expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
        // A document no app opens, with two atoms below it, linked to: its inspector, Inside at top of phone stack + Info section with Kind and Changed (UX13, FL1).
        await page!.go(`${origin}/atoms/${ids.letter}`);
        expect(await page!.until(`document.querySelector(".inspector .field-row.inside")`)).toBe(true);
        expect(await page!.evaluate<string[]>(`[document.querySelector(".inspector .field-row.inside dt").textContent, document.querySelector(".inspector .field-row.inside dd").textContent]`)).toEqual(["Inside", "2 items"]);
        const infoRows = Object.fromEntries(await info());
        expect(infoRows.Kind).toBe("Document");
        expect(typeof infoRows.Changed).toBe("string");
        // The top bar names it whole: the heading is not drawn, and is still read.
        expect(await page!.evaluate<[string, boolean]>(`(() => { const h = document.querySelector(".inspector-name"); return [h.textContent, h.classList.contains("visually-hidden")]; })()`)).toEqual(["letter", true]);
        // Inside: its list, a step at the same address; back the inspector; forward and a reload the list.
        const before = await page!.evaluate<number>("history.length");
        expect(await page!.press("Inside")).toBe(true);
        const list = `!document.querySelector(".inspector") && [...document.querySelectorAll(".atoms-stack .row-title")].map(t => t.textContent).join() === "page 1,page 2"`;
        expect(await page!.until(list)).toBe(true);
        expect(await page!.evaluate<[string, number]>("[location.pathname, history.length]")).toEqual([`/atoms/${ids.letter}`, before + 1]);
        // Its way back would say the title again: it says "Back", and is still read as where it goes.
        expect(await page!.evaluate<[string, string]>(`(() => { const b = document.querySelector(".main .back"); return [b.querySelector(".back-label").textContent, b.getAttribute("aria-label")]; })()`)).toEqual(["Back", "Back to letter"]);
        await page!.evaluate("history.back()");
        expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "letter"`)).toBe(true);
        await page!.evaluate("history.forward()");
        expect(await page!.until(list)).toBe(true);
        await page!.reload();
        expect(await page!.until(list)).toBe(true);
        // One below: "1 item"; 101 below, a first page of 100 that says there are more: "100 or more"; none: no Inside.
        await page!.go(`${origin}/atoms/${ids.single}`);
        expect(await page!.until(`document.querySelector(".inspector .field-row.inside dd")?.textContent === "1 item"`)).toBe(true);
        await page!.go(`${origin}/atoms/${ids.hundred}`);
        expect(await page!.until(`document.querySelector(".inspector .field-row.inside dd")?.textContent === "100 or more"`)).toBe(true);
        await page!.go(`${origin}/atoms/${ids.none}`);
        expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "none"`)).toBe(true);
        expect(await page!.until(`document.querySelectorAll(".inspector .fields.info .field-row").length >= 2`)).toBe(true);
        expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector .field-row.inside")`)).toBe(true);
        // A name the top bar cuts: the heading is drawn.
        await page!.go(`${origin}/atoms/${ids.long}`);
        expect(await page!.until(`document.querySelector(".inspector-name")?.textContent.startsWith("A name long")`)).toBe(true);
        expect(await page!.until(`!document.querySelector(".inspector-name").classList.contains("visually-hidden")`)).toBe(true);
        // A press whose view is left before the apps answer is done with: Home stays Home.
        await page!.go(`${origin}/atoms/${ids.place}`);
        expect(await page!.until(`[...document.querySelectorAll(".atoms-stack .row-title")].some(t => t.textContent === "memo")`)).toBe(true);
        await page!.evaluate(`(() => { window.__delayedAppsStarted = false; window.__delayedAppsDone = false; const gate = new Promise(r => { window.__releaseApps = r; }); const fetched = window.fetch; window.fetch = (url, ...rest) => String(url).includes("/api/v1/apps?for=") ? (window.__delayedAppsStarted = true, gate.then(() => fetched(url, ...rest)).finally(() => { window.__delayedAppsDone = true; })) : fetched(url, ...rest); })()`);
        expect(await page!.press("memo")).toBe(true);
        expect(await page!.until(`window.__delayedAppsStarted === true`)).toBe(true);
        expect(await page!.press("Home")).toBe(true);
        expect(await page!.until(`location.pathname === "/" && !!document.querySelector(".home")`)).toBe(true);
        expect(await page!.evaluate<boolean>(`window.__delayedAppsDone`)).toBe(false);
        await page!.evaluate(`window.__releaseApps()`);
        expect(await page!.until(`window.__delayedAppsDone === true`)).toBe(true);
        await nextFrames(page!);
        expect(await page!.evaluate<[string, boolean, boolean]>(`[location.pathname, !!document.querySelector(".home"), !document.querySelector(".app-view, .consent-actions")]`)).toEqual(["/", true, true]);
        // An app that could not open a document pressed: its inspector, saying why (UX6).
        await page!.go(`${origin}/atoms/${ids.place}`);
        expect(await page!.until(`[...document.querySelectorAll(".atoms-stack .row-title")].some(t => t.textContent === "memo")`)).toBe(true);
        await page!.evaluate(`(() => { const fetched = window.fetch; window.fetch = (url, ...rest) => String(url).endsWith("/open") ? Promise.reject(new TypeError("offline")) : fetched(url, ...rest); })()`);
        expect(await page!.press("memo")).toBe(true);
        expect(await page!.until(`location.pathname === "/atoms/${ids.memo}" && document.querySelector(".inspector-name")?.textContent === "memo" && document.querySelector(".atoms-stack .banner.failure .banner-text")?.textContent.length > 0`)).toBe(true);
        expect(await page!.evaluate<boolean>(`!document.querySelector(".app-view")`)).toBe(true);
      }
      // In columns: a document with atoms below it keeps its column beside its inspector, the heading drawn.
      await size(1280, 800, false);
      await page!.go(`${origin}/atoms/${ids.letter}`);
      expect(await page!.until(`[...document.querySelectorAll(".column:last-child .row-title")].map(t => t.textContent).join() === "page 1,page 2"`)).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-pane .inspector-name")?.textContent === "letter"`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector-name").classList.contains("visually-hidden") && !document.querySelector(".inspector .field-row.inside")`)).toBe(true);
    } finally {
      await size(1280, 800, false);
    }
  }, 120_000);

  test("UX14 the inspector says the time in full, in the region's order and clock; a long value goes under its name, at one layout however many fields", async () => {
    await size(390, 844, true);
    try {
      await language("en-GB");
      await visit("root", `/atoms/${ids.june}`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "june"`)).toBe(true);
      const gbInfo = Object.fromEntries(await info());
      expect([gbInfo.Kind, gbInfo.Changed]).toEqual(["Document", "10 June 2026 at 23:20"]);
      await language("en-US");
      await page!.reload();
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "june"`)).toBe(true);
      const usInfo = Object.fromEntries((await info()).map(([name, value]) => [name, value!.replace(/ /g, " ")]));
      expect([usInfo.Kind, usInfo.Changed]).toEqual(["Document", "June 10, 2026 at 11:20 PM"]);
      // A long value under its name, from the same edge; a short one beside it.
      await page!.go(`${origin}/atoms/${ids.fields}`);
      expect(await page!.until(`[...document.querySelectorAll(".inspector dt")].some(t => t.textContent === "Summary")`)).toBe(true);
      const placed = await page!.evaluate<Record<string, { under: boolean; align: string; below: boolean }>>(`Object.fromEntries([...document.querySelectorAll(".inspector .field-row")].map(f => { const name = f.querySelector("dt"), value = f.querySelector("dd"); return [name.textContent, { under: f.classList.contains("under"), align: getComputedStyle(value).textAlign, below: value.getBoundingClientRect().top >= name.getBoundingClientRect().bottom - 1 }]; }))`);
      expect(placed.Summary).toEqual({ under: true, align: "left", below: true });
      expect(placed.Kind).toEqual({ under: false, align: "right", below: false });
      // 3,000 fields, each under its name: drawn, and the page free again, within a second and a half.
      const began = Date.now();
      await page!.go(`${origin}/atoms/${ids.heavy}`);
      expect(await page!.until(`document.querySelectorAll(".inspector .fields.content .field-row.under").length === 3000`)).toBe(true);
      expect(Date.now() - began).toBeLessThan(1500 * (process.env.CI ? 3 : 1));
    } finally {
      await language("");
      await size(1280, 800, false);
    }
  }, 60_000);

  test("UX17 the source asked for, closed on each atom, none for an atom not got; no segments, no select; the other apps a sheet; names and values as words", async () => {
    await size(390, 844, true);
    try {
      await language("en-GB");
      await visit("root", `/atoms/${ids.fields}`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "fields"`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector .segment, .inspector [role=tablist], .inspector select")`)).toBe(true);
      const toggle = `(() => { const b = document.querySelector(".inspector .source-part .button"); return b && [b.textContent, b.getAttribute("aria-expanded"), !!document.querySelector(".inspector pre.source")]; })()`;
      expect(await page!.until(`${toggle}?.[0] === "Show source"`)).toBe(true);
      expect(await page!.evaluate(toggle)).toEqual(["Show source", "false", false]);
      // Quiet: the source is not the view's main action.
      expect(await page!.evaluate<boolean>(`document.querySelector(".inspector .source-part .button").classList.contains("quiet")`)).toBe(true);
      expect(await page!.press("Show source")).toBe(true);
      expect(await page!.until(`${toggle}?.[0] === "Hide source"`)).toBe(true);
      expect(await page!.evaluate(toggle)).toEqual(["Hide source", "true", true]);
      expect(await page!.evaluate<string>(`document.querySelector(".inspector pre.source").textContent`)).toContain(`"pageCount": 3`);
      // FL1, UX17: Content section comes before Info section (UX16 Sections, no segmented tabs);
      // Content holds user doc fields + "Show source" (alongside Open in); Info holds read-only kernel metadata.
      expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".inspector .section-heading")].map(h => h.textContent)`)).toEqual(["Content", "Info"]);
      const contentFields = await page!.evaluate<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll(".inspector .fields.content .field-row")].map(f => [f.querySelector("dt").textContent, f.querySelector("dd").textContent]))`);
      expect(contentFields).toMatchObject({ "Updated by": "ada", "Page count": "3", URL: "https://example.test/a", Done: "Yes", Draft: "No", Due: "2 March 2027", "URL path": "/a", "Line2 text": "x", "JSON URI": "y", "HTML API": "z" });
      expect(contentFields.Sent).toMatch(/^2 March 2027 at \d\d:\d\d$/);
      const infoFields = Object.fromEntries(await info());
      expect(infoFields).toMatchObject({ Kind: "Document", ID: ids.fields, Type: "atom", Revision: "1", "Created by": "avioos", "Updated by": "avioos" });
      expect(infoFields.Path).toContain("fields");
      // Technical details (ID, Type, Revision) appear last in quieter colour.
      const infoOrder = (await info()).map(([k]) => k);
      expect(infoOrder.slice(-3)).toEqual(["ID", "Type", "Revision"]);
      const quietTech = await page!.evaluate<boolean>(
        `[...document.querySelectorAll(".inspector .fields.info .field-row")].slice(-3).every(r => r.querySelector("dd")?.classList.contains("inspector-quiet"))`,
      );
      expect(quietTech).toBe(true);
      // MK13: BiDi overrides and C0 controls in name, doc keys/values, and Show source are sanitized/escaped.
      const bidiAtom = await atom!.kernel.create({
        parent_id: await directoryOf((await atom!.kernel.byUrn("user/root"))!.id),
        doc: { name: "invoice\u202efdp.exe", type: "atom", ["status\u202e"]: "approved\u202edeneid", note: "hello\u0007\u202eworld" },
      });
      try {
        await page!.go(`${origin}/atoms/${bidiAtom.id}`);
        expect(await page!.until(`document.querySelector(".inspector-name") !== null`)).toBe(true);
        expect(await page!.press("Show source")).toBe(true);
        expect(await page!.until(`document.querySelector(".inspector pre.source") !== null`)).toBe(true);
        const bidiCheck = await page!.evaluate<{ hasRaw: boolean; dir: string | null; src: string }>(`(() => {
          const el = document.querySelector(".inspector");
          const pre = el.querySelector("pre.source");
          const text = el.textContent ?? "";
          return { hasRaw: /[\\u202e\\u0007]/.test(text), dir: pre.getAttribute("dir"), src: pre.textContent ?? "" };
        })()`);
        expect(bidiCheck.hasRaw).toBe(false);
        expect(bidiCheck.dir).toBe("ltr");
        expect(bidiCheck.src).toContain("\\u202E");
        expect(bidiCheck.src).toContain("\\u0007");
      } finally {
        await atom!.kernel.remove(bidiAtom.id);
      }
      await page!.go(`${origin}/atoms/${ids.fields}`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "fields"`)).toBe(true);
      // The other apps: a sheet titled "Open with", two of one name told apart by scope and version; Cancel closes it.
      expect(await page!.until(`[...document.querySelectorAll(".inspector button")].some(b => b.textContent === "Open with…")`)).toBe(true);
      expect(await page!.press("Open with…")).toBe(true);
      expect(await page!.until(`document.querySelector("dialog[aria-label='Open with'] .sheet-title")?.textContent === "Open with"`)).toBe(true);
      // Its rows an inset group the sheet's ground shows, in the light and the dark.
      for (const value of ["light", "dark"] as const) {
        await scheme(value);
        expect(await page!.evaluate<boolean>(`(() => { const g = getComputedStyle(document.querySelector(".sheet ul.inset")), s = getComputedStyle(document.querySelector(".sheet")); return g.backgroundColor !== s.backgroundColor && parseFloat(g.borderTopLeftRadius) > 0; })()`)).toBe(true);
      }
      await scheme("light");
      const offered = await page!.evaluate<{ title: string; detail: string | null }[]>(`[...document.querySelectorAll(".sheet .row")].map(r => ({ title: r.querySelector(".row-title").textContent, detail: r.querySelector(".row-detail")?.textContent ?? null }))`);
      expect(offered.length).toBe(2);
      for (const row of offered) expect(row.title === "Viewer" ? /^@ux1[27] 1\.0\.0$/.test(row.detail ?? "") : row.detail === null).toBe(true);
      expect(await page!.press("Cancel")).toBe(true);
      expect(await page!.until(`!document.querySelector(".sheet")`)).toBe(true);
      // A row pressed: the atom open in that app.
      expect(await page!.press("Open with…")).toBe(true);
      expect(await page!.until(`document.querySelector(".sheet .row")`)).toBe(true);
      const chosen = await page!.evaluate<string>(`document.querySelector(".sheet .row .row-title").textContent`);
      await page!.evaluate(`document.querySelector(".sheet .row").click()`);
      await consented();
      expect(await page!.evaluate<string>(`document.querySelector(".app-view .band-title").textContent`)).toBe(chosen);
      // Another atom: its source closed again.
      await page!.go(`${origin}/atoms/${ids.none}`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "none"`)).toBe(true);
      expect(await page!.evaluate(toggle)).toEqual(["Show source", "false", false]);
      // An atom listed and not got (W7): minimal Info (Kind, Path, quiet Type), no Content section, no source, no Open in, zero /can or /apps?for= probes.
      await size(1280, 800, false);
      await visit("ada", "/atoms");
      expect(await page!.until(`[...document.querySelectorAll(".row-title")].some(t => t.textContent === "closed")`)).toBe(true);
      await page!.evaluate(`performance.clearResourceTimings()`);
      expect(await page!.press("closed")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "closed"`)).toBe(true);
      await nextFrames(page!, 4);
      const w7Probes = await page!.evaluate<string[]>(
        `performance.getEntriesByType("resource").map(e => e.name).filter(u => u.includes("/can/") || u.includes("/apps?for=") || u.includes("/registry/"))`,
      );
      expect(w7Probes).toEqual([]);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector .source-part")`)).toBe(true);
      expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".inspector .section-heading")].map(h => h.textContent)`)).toEqual(["Info"]);
      expect((await info()).map(([k]) => k)).toEqual(["Kind", "Path", "Type"]);
      // FL1, AG12: atom written by an agent shows "by an agent" provenance and plain-word "You" / owner in Info.
      const adaDir = await directoryOf(ids.ada!);
      const agentWritten = await atom!.kernel.transaction(
        tx => tx.create({ parent_id: adaDir, doc: { name: "agent-draft", type: "atom", note: "hello" } }),
        { agent: "agent-demo-id", for: ids.ada! },
      );
      await visit("ada", `/atoms/${agentWritten.id}`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "agent-draft" && document.querySelector(".inspector").innerText.includes("Permissions")`)).toBe(true);
      const agInfo = Object.fromEntries(await info());
      expect(agInfo.Owner).toBe("You");
      expect(agInfo["Created by"]).toBe("You · by an agent");
      expect(agInfo["Updated by"]).toBe("You · by an agent");
      expect(agInfo.Permissions).toBe("Can view, edit, delete, and share");
      expect(await page!.evaluate<string>(`document.querySelector(".inspector").innerText`)).not.toContain(ids.ada!);
      // FL1: admin inspecting another user's atom under user.directories resolves Owner and actor names (never raw user IDs or "Managed by avioos").
      await visit("root", `/atoms/${agentWritten.id}`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "agent-draft" && document.querySelector(".inspector").innerText.includes("ada@atom.test")`)).toBe(true);
      const adminViewInfo = Object.fromEntries(await info());
      expect(adminViewInfo.Owner).toBe("ada@atom.test");
      expect(adminViewInfo["Created by"]).toBe("ada@atom.test · by an agent");
      expect(adminViewInfo["Updated by"]).toBe("ada@atom.test · by an agent");
      expect(adminViewInfo.Permissions).toBe("Can view only");
      expect(await page!.evaluate<string>(`document.querySelector(".inspector").innerText`)).not.toContain(ids.ada!);
      await atom!.kernel.remove(agentWritten.id);
    } finally {
      await language("");
      await size(1280, 800, false);
    }
  }, 60_000);

  test("UX18 going down and up a stack each starts one slide, from the trailing and the leading edge, in --push; a place, an app and the ⓘ start none; none with less motion, without the API, or after a swipe; a press during a slide acts", async () => {
    await size(390, 844, true);
    const moves = () => page!.evaluate<string[]>("window.__moves");
    const list = (name: string) => `[...document.querySelectorAll(".atoms-stack .row-title")].some(t => t.textContent === "${name}")`;
    // A swipe: a back the browser draws itself, its popstate said with hasUAVisualTransition. Listened
    // for before the shell listens, so that the shell is told of the swipe alone.
    const swipe = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `addEventListener("popstate", event => { if (event.hasUAVisualTransition || !window.__swipe) return; window.__swipe = false; event.stopImmediatePropagation(); dispatchEvent(new PopStateEvent("popstate", { state: event.state, hasUAVisualTransition: true })); });`,
    });
    // Motion asked for, whatever the machine's own setting (a runner may ask for less).
    const motion = () => page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    try {
      await motion();
      await page!.send("Page.resetNavigationHistory");
      await visit("root", `/atoms/${ids.place}`);
      expect(await page!.until(list("sub"))).toBe(true);
      await page!.evaluate(WATCH_MOVES);
      const placeTitle = await page!.evaluate<string>(`document.querySelector(".main .top-bar-title").textContent`);
      expect(await page!.evaluate<number>(`(v => (v.endsWith("ms") ? parseFloat(v) : parseFloat(v) * 1000))(getComputedStyle(document.documentElement).getPropertyValue("--push").trim())`)).toBe(300);
      // Down: one slide, "down", the new view from the trailing edge; up: one, "up", from the leading edge.
      expect(await page!.press("sub")).toBe(true);
      expect(await page!.until(list("deep"))).toBe(true);
      expect(await page!.until(`window.__drawn.length === 1`)).toBe(true);
      expect(await page!.press("Back to ")).toBe(true);
      expect(await page!.until(list("sub"))).toBe(true);
      expect(await page!.until(`window.__drawn.length === 2`)).toBe(true);
      expect(await moves()).toEqual(["down", "up"]);
      // Each slide began from the view before it: the list's title going down, sub's going up.
      expect(await page!.evaluate<string[]>("window.__before")).toEqual([placeTitle, "sub"]);
      const drawn = await page!.evaluate<{ move: string; all: { on: string | null; name: string; ms: number; from: string | null }[] }[]>("window.__drawn");
      const of = (i: number, on: string) => drawn[i]!.all.find(a => a.on === on);
      expect([of(0, "::view-transition-new(root)")?.name, of(0, "::view-transition-old(root)")?.name, of(0, "::view-transition-new(root)")?.ms]).toEqual(["move-from-trailing", "move-to-leading", 300]);
      expect([of(1, "::view-transition-new(root)")?.name, of(1, "::view-transition-old(root)")?.name]).toEqual(["move-from-leading", "move-to-trailing"]);
      // From the trailing edge going down, from the leading edge going up.
      // (The browser writes translateX(n) as translate(n).)
      expect([of(0, "::view-transition-new(root)")?.from, of(1, "::view-transition-new(root)")?.from].map(t => t?.replace("translateX(", "translate("))).toEqual(["translate(100%)", "translate(-30%)"]);
      // The tab bar is pictured apart from the view and moves in none of them; the top bar fades.
      expect(await page!.evaluate<string[][]>("window.__bars")).toEqual([["tab-bar"], ["tab-bar"]]);
      expect(drawn.flatMap(d => d.all).some(a => /tab-bar|side-bar/.test(a.on ?? ""))).toBe(false);
      expect(of(0, "::view-transition-new(top-bar)")?.name).toStartWith("-ua-view-transition-fade-in");
      // The browser's forward slides as going down.
      await page!.evaluate("history.forward()");
      expect(await page!.until(list("deep"))).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(list("sub"))).toBe(true);
      expect(await moves()).toEqual(["down", "up", "down", "up"]);
      // An app opened, its ⓘ, and a change of place: at once.
      expect(await page!.press("memo")).toBe(true);
      await consented();
      expect(await page!.press("About memo")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "memo"`)).toBe(true);
      // Closed, the ⓘ and the app: at once too.
      await page!.evaluate("history.back()");
      expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(list("sub"))).toBe(true);
      expect(await page!.press("Home")).toBe(true);
      expect(await page!.until(`document.querySelector(".home")`)).toBe(true);
      expect((await moves()).length).toBe(4);
      // Inside is going down.
      await page!.go(`${origin}/atoms/${ids.letter}`);
      expect(await page!.until(`document.querySelector(".inspector .field-row.inside")`)).toBe(true);
      await page!.evaluate(WATCH_MOVES);
      expect(await page!.press("Inside")).toBe(true);
      expect(await page!.until(list("page 1"))).toBe(true);
      expect(await moves()).toEqual(["down"]);
      // A press during a slide ends it and acts: down and back within 100 ms lands on the list.
      await page!.go(`${origin}/atoms/${ids.place}`);
      expect(await page!.until(list("sub"))).toBe(true);
      await page!.evaluate(WATCH_MOVES);
      // A person's press, as the browser's input: the row, then the way back 50 ms later, during the slide.
      const tap = async (selector: string) => {
        const at = await page!.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        for (const type of ["mousePressed", "mouseReleased"]) await page!.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
      };
      await page!.evaluate(`document.querySelectorAll(".atoms-stack .row").forEach(r => { if (r.textContent.startsWith("sub")) r.id = "tap-sub"; })`);
      await tap("#tap-sub");
      expect(await page!.until("!!document.documentElement.dataset.move")).toBe(true);
      await tap(".main .back");
      expect(await page!.until(`location.pathname === "/atoms/${ids.place}" && ${list("sub")}`)).toBe(true);
      // timer-wait: past view-transition duration to confirm aborted slide stays at place
      await Bun.sleep(400);
      expect(await page!.evaluate<string>("location.pathname")).toBe(`/atoms/${ids.place}`);
      // A swipe the browser drew itself (hasUAVisualTransition): no slide.
      expect(await page!.press("sub")).toBe(true);
      expect(await page!.until(list("deep"))).toBe(true);
      const counted = (await moves()).length;
      await page!.evaluate(`window.__swipe = true; history.back()`);
      expect(await page!.until(list("sub"))).toBe(true);
      expect((await moves()).length).toBe(counted);
      // Less motion asked: none, and the views change.
      await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      expect(await page!.press("sub")).toBe(true);
      expect(await page!.until(list("deep"))).toBe(true);
      expect((await moves()).length).toBe(counted);
      await motion();
      // Without View Transitions: the views still change.
      await page!.evaluate("history.back()");
      expect(await page!.until(list("sub"))).toBe(true);
      await page!.evaluate("document.startViewTransition = undefined");
      expect(await page!.press("sub")).toBe(true);
      expect(await page!.until(list("deep"))).toBe(true);
      expect(await page!.press("Back to ")).toBe(true);
      expect(await page!.until(list("sub"))).toBe(true);
    } finally {
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: swipe.identifier });
      await page!.send("Emulation.setEmulatedMedia", { features: [] });
      await size(1280, 800, false);
    }
  }, 60_000);
});

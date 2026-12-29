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
import { digestOf } from "./secrets";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, nextFrames, openChrome, requireChromeInCi, resize, shellReady, untilLaidOut, type Page } from "./testing/chrome";
import { keepPrefs } from "./yours/prefs";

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

const sessions = new Map<string, string>();
const sessionFor = async (userId: Id): Promise<string> => {
  const hit = sessions.get(userId);
  if (hit !== undefined) return hit;
  const digest = digestOf((await atom!.kernel.transaction(tx => makeSession(tx, userId, "password"))).token);
  sessions.set(userId, digest);
  return digest;
};

const tested = async (req: Request): Promise<Asker> => {
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const who = /(?:^|; )as=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  if (who !== undefined && ids[who] !== undefined) return { user: ids[who]!, how: "session", session: await sessionFor(ids[who]!) };
  return { user: rootId, how: "session", session: await sessionFor(rootId) };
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
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: standingAskers(() => atom!.kernel, tested), builtinApps: [] });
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
  await keepPrefs(kernel, rootId, { atoms_view: "columns" });
  await keepPrefs(kernel, ids.fresh, { atoms_view: "columns" });
  await keepPrefs(kernel, ids.ada, { atoms_view: "columns" });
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
const size = (width: number, height: number, mobile: boolean) => {
  return resize(
    page!,
    { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile },
    shellReady(height),
  );
};
const scheme = (value: "light" | "dark") => page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
const visit = async (who: string, path: string) => {
  await page!.go(origin);
  await as(who);
  await page!.go(`${origin}${path}`);
};
const mineRows = () => page!.evaluate<string[]>(`[...document.querySelectorAll(".home .inset .row-title")].map(t => t.textContent)`);

describe.skipIf(chrome === null)("the shell's second reading (UX12, UX15, UX16, UX19)", () => {
  test("UX12 Home: today's date as h1 with no top bar on wide screens, taking focus; Carry on in an inset group omitting unreadable atoms, See all when more; First day when brand new; zero eager /me/prefs or /apps", async () => {
    await size(1280, 800, false);
    // Seed 7 opened items for ada (6 shown + "See all") plus the unreadable `closed` atom (must be silently omitted).
    const now = Date.now();
    await atom!.kernel.recordOpened([
      { userId: ids.ada!, atomId: ids.closed!, at: now - 100 },
      { userId: ids.ada!, atomId: ids.bravo!, at: now - 1000 },
      { userId: ids.ada!, atomId: ids.foxtrot!, at: now - 2000 },
      { userId: ids.ada!, atomId: ids.delta!, at: now - 3000 },
      { userId: ids.ada!, atomId: ids.hotel!, at: now - 4000 },
      { userId: ids.ada!, atomId: ids.echo!, at: now - 5000 },
      { userId: ids.ada!, atomId: ids.alpha!, at: now - 6000 },
      { userId: ids.ada!, atomId: ids.charlie!, at: now - 7000 },
    ]);
    await visit("ada", "/");
    expect(await page!.until(`document.querySelector(".home-title")?.textContent?.trim().length > 0`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".home-title").tagName`)).toBe("H1");
    // On a wide screen Home's title lives in the top bar.
    expect(await page!.evaluate<boolean>(`Boolean(document.querySelector(".main .top-bar .home-title"))`)).toBe(true);
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 6`)).toBe(true);
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(h => h.textContent)`)).toEqual(["Carry on"]);
    // The one ada may list and not get (`closed`) is silently omitted from Carry on.
    expect(await mineRows()).toEqual(["bravo", "foxtrot", "delta", "hotel", "echo", "alpha"]);
    // Each a row with its time; in an inset group of the pane's colour and radius.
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
    // See all, where Carry on holds more than Home shows: goes to one's own directory (/atoms where My Atoms is all).
    expect(await page!.until(`document.querySelector(".section-action")?.textContent === "See all"`)).toBe(true);
    expect(await page!.press("See all")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".crumbs")?.textContent === "My Atoms"`)).toBe(true);

    // SH4, FL2: Home never eagerly fetches /api/v1/me/prefs or /api/v1/apps (stays within the 4-request Home budget).
    await visit("root", "/");
    expect(await page!.until(`document.querySelector(".home-title") && !document.querySelector(".waiting")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`performance.getEntriesByType("resource").some(e => e.name.includes("/api/v1/me/prefs") || e.name.includes("/api/v1/apps"))`)).toBe(false);

    // First day: fresh user with empty own directory, no agent, nothing waiting sees the lazy First day welcome (two cards).
    await visit("fresh", "/");
    expect(await page!.until(`document.querySelector('[data-home-first="1"]') !== null`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".home-first-title")?.textContent?.trim() ?? ""`)).toBe("This is your place, fresh.");
    expect(await page!.evaluate<number>(`document.querySelectorAll(".home-first-card").length`)).toBe(2);

    // No directory: calm empty-day Home without Carry on or Apps sections.
    await visit("nodir", "/");
    expect(await page!.until(`document.querySelector(".home-title") && !document.querySelector(".waiting")`)).toBe(true);
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(h => h.textContent)`)).toEqual([]);
  }, 60_000);

  test("UX12 on a phone Home puts the date and Search on one line with no empty top bar; Settings › Apps shows app letter tiles on the tile tint", async () => {
    await size(390, 844, true);
    try {
      await visit("root", "/");
      expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
      // On a phone, date and Search share the top bar row.
      expect(await page!.evaluate<boolean>(`!!document.querySelector(".main .top-bar .home-title") && !!document.querySelector('.main .top-bar button[aria-label="Search"]')`)).toBe(true);
      // Apps now live in Settings › Apps (SH7): letter tiles on --tile / --on-tile.
      await visit("root", "/settings/apps");
      expect(await page!.until(`document.querySelectorAll(".settings-app-tile").length >= 2`)).toBe(true);
      const tiles = await page!.evaluate<{ name: string; letter: string; ground: string; ink: string }[]>(
        `[...document.querySelectorAll('[data-app-entry]')].map(a => { const t = a.querySelector(".settings-app-tile"); const s = getComputedStyle(t); return { name: a.querySelector(".ld-card-title").textContent.trim(), letter: t.textContent.trim(), ground: s.backgroundColor, ink: s.color }; })`,
      );
      const tokens = await page!.evaluate<{ tile: string; on: string }>(`(() => { const p = document.createElement("span"); p.style.background = "var(--tile)"; p.style.color = "var(--on-tile)"; document.body.append(p); const s = getComputedStyle(p); const r = { tile: s.backgroundColor, on: s.color }; p.remove(); return r; })()`);
      expect(tiles.some(t => t.name === "Viewer" && t.letter === "V")).toBe(true);
      expect(tiles.every(t => t.ground === tokens.tile && t.ink === tokens.on)).toBe(true);
    } finally {
      await size(1280, 800, false);
    }
  }, 60_000);

  test("UX15 a whole view with nothing in it shows its sign, title and words; My Atoms alone and empty across the columns", async () => {
    await size(1280, 800, false);
    await visit("fresh", "/atoms");
    expect(await page!.until(`document.querySelector(".column.whole .empty-view .empty-title")?.textContent === "My Atoms is empty"`)).toBe(true);
    expect(await untilLaidOut(page!, ".empty-view")).toBe(true);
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
    expect(await page!.until(`[...document.querySelectorAll('[role="menu"] .atom-menu-label')].some(t => t.textContent === "Show system atoms")`)).toBe(true);
    expect(await page!.press("Show system atoms")).toBe(true);
    // System heading in Columns first-level (UX16):
    expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
    const system = await page!.evaluate<string>(`${styleOf}(document.querySelector(".first-level .section-heading"))`);
    expect(await page!.evaluate<boolean>(`(() => { const h = document.querySelector(".first-level .section-heading"); return document.querySelector(\`[role="listbox"][aria-labelledby="\${h.id}"]\`) !== null; })()`)).toBe(true);
    await visit("ada", "/");
    expect(await page!.until(`document.querySelectorAll(".home .section-heading").length >= 1`)).toBe(true);
    const home = await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(${styleOf})`);
    expect(new Set(home)).toEqual(new Set([system]));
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
    // A folder's long name as ⌘K's heading keeps to one line, cut inside the box.
    const long = await page!.evaluate<{ grew: number; cut: boolean }>(`(() => { const h = document.querySelector('[role="listbox"] [role="group"] .section-heading'); const one = h.getBoundingClientRect().height; const was = h.textContent; h.textContent = "A folder with a long name ".repeat(20); const got = { grew: h.getBoundingClientRect().height - one, cut: h.scrollWidth > h.clientWidth && getComputedStyle(h).overflowX === "hidden" && getComputedStyle(h).textOverflow === "ellipsis" }; h.textContent = was; return got; })()`);
    expect(long).toEqual({ grew: 0, cut: true });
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
  await page!.until(`document.querySelector(".app-view") || document.querySelector(".consent-title")`);
  if (await page!.evaluate<boolean>(`!!document.querySelector(".consent-title")`)) {
    await page!.until(`(() => { const b = [...document.querySelectorAll("dialog[open] .sheet-actions button")].find(x => x.textContent?.trim() === "Allow"); return b && !b.disabled; })()`);
    expect(await page!.press("Allow")).toBe(true);
  }
  expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
  expect(await page!.until(`window.__keptOk === true || (!window.__keptPending && (window.__keptPending = true, fetch("/api/v1/me/apps").then(r => r.json()).then(d => { window.__keptOk = d.consents.length > 0; window.__keptPending = false; }), false))`)).toBe(true);
  await page!.evaluate(`delete window.__keptOk; delete window.__keptPending`);
};
const language = async (accept: string) => page!.send("Emulation.setUserAgentOverride", { userAgent: await page!.evaluate<string>("navigator.userAgent"), acceptLanguage: accept });
const rows = (where: string) => page!.evaluate<string[]>(`[...document.querySelectorAll("${where} .row-title")].map(t => t.textContent)`);
const info = () => page!.evaluate<string[][]>(`[...document.querySelectorAll(".inspector .fields.info .field-row, .inspector .fields.info-more .field-row")].map(f => [f.querySelector("dt").textContent, f.querySelector("dd").textContent])`);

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

  test("UX13 on a phone, a document no app opens shows its inspector with a calm note; a document an app opens opens in PhoneRead (or asks consent once for an outside app); Back returns to the list", async () => {
    try {
      await size(390, 844, true);
      await visit("root", `/atoms/${ids.place}`);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "memo") && document.querySelector(".main .top-bar-title")?.textContent?.trim() === "bee@atom.test"`)).toBe(true);
      const listTitle = "bee@atom.test";
      // A document no app opens (`letter`): opens in PhoneRead with Inspector + "No app opens this type.".
      expect(await page!.press("letter")).toBe(true);
      expect(await page!.until(`document.querySelector(".phone-read") && document.querySelector(".inspector") && document.body.textContent.includes("No app opens this type.")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".app-view")`)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "memo")`)).toBe(true);
      // A document an outside app opens (`memo`): opens in PhoneRead, prompts for consent, then opens Viewer.
      expect(await page!.press("memo")).toBe(true);
      await page!.until(`document.querySelector(".explorer-unconsented button") || document.querySelector("iframe.app-frame") || document.querySelector(".app-view")`);
      const unconsentedBtn = await page!.evaluate<boolean>(`Boolean(document.querySelector(".explorer-unconsented button"))`);
      if (unconsentedBtn) {
        expect(await clickWhen(page!, `document.querySelector(".explorer-unconsented button")`)).toBe(true);
        await consented();
        const first = await page!.evaluate<{ scope: string; version: string }>(`fetch("/api/v1/apps?for=${ids.memo}").then(r => r.json()).then(d => d.apps[0])`);
        expect(await page!.evaluate<string>(`document.querySelector(".app-view .band-note").textContent`)).toStartWith(`${first.scope} ${first.version} `);
        // The band's ⓘ: the inspector, a step at the same address; its way back, the app.
        const length = await page!.evaluate<number>("history.length");
        const band = await page!.evaluate<string>(`document.querySelector(".app-view .band-title").textContent`);
        expect(await page!.press("Info memo")).toBe(true);
        expect(await page!.until(`!document.querySelector(".app-view") && document.querySelector(".inspector-name")?.textContent === "memo"`)).toBe(true);
        expect(await page!.evaluate<number>("history.length")).toBe(length + 1);
        expect(await page!.evaluate<string>("location.pathname")).toBe(`/atoms/${ids.memo}`);
        expect(await page!.evaluate<string>(`document.querySelector(".main .back").getAttribute("aria-label")`)).toBe(`Back to ${band}`);
        expect(await page!.press(`Back to ${band}`)).toBe(true);
        expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
        await page!.evaluate("history.back()");
        expect(await page!.until(`!document.querySelector(".app-view")`)).toBe(true);
      }
      // Back from PhoneRead returns to the folder list cleanly.
      if (await page!.evaluate<boolean>(`!!document.querySelector(".phone-read")`)) {
        await page!.evaluate("history.back()");
      }
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "memo") && document.querySelector(".main .top-bar-title")?.textContent?.trim() === ${JSON.stringify(listTitle)}`)).toBe(true);

      // Direct link to a document no app opens (`none`): opens PhoneRead showing Inspector with Info section.
      await page!.go(`${origin}/atoms/${ids.none}`);
      expect(await page!.until(`document.querySelector(".phone-read .inspector") && document.querySelectorAll(".inspector .fields.info .field-row").length >= 2`)).toBe(true);

      // The heading is read and not drawn where the top bar shows the name whole, and drawn where the bar cuts it:
      // for a document, and for a folder in More › Info.
      const heading = () => page!.evaluate<{ name: string; drawn: boolean }>(`(() => { const h = document.querySelector(".inspector-name"); return { name: h.textContent.trim(), drawn: !h.classList.contains("visually-hidden") }; })()`);
      expect(await heading()).toEqual({ name: "none", drawn: false });
      const long = String((await atom!.kernel.get(ids.long!))!.doc.name);
      await page!.go(`${origin}/atoms/${ids.long}`);
      expect(await page!.until(`document.querySelector(".phone-read .inspector-name:not(.visually-hidden)") !== null`)).toBe(true);
      expect(await heading()).toEqual({ name: long, drawn: true });
      const folder = (await atom!.kernel.create({ parent_id: ids.long!, doc: { name: `${long}, a folder`, type: "atom.folder" } })).id;
      await page!.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Info")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".atoms-stack .inspector-name:not(.visually-hidden)") !== null`)).toBe(true);
      expect(await heading()).toEqual({ name: `${long}, a folder`, drawn: true });

      // An app that could not open a document pressed: PhoneRead shows failure banner and Inspector (UX6).
      await page!.go(`${origin}/atoms/${ids.place}`);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "memo")`)).toBe(true);
      await page!.evaluate(`(() => { const fetched = window.fetch; window.fetch = (url, ...rest) => String(url).endsWith("/open") ? Promise.reject(new TypeError("offline")) : fetched(url, ...rest); })()`);
      expect(await page!.press("memo")).toBe(true);
      expect(await page!.until(`document.querySelector(".phone-read .banner.failure .banner-text")?.textContent.length > 0 && document.querySelector(".phone-read .inspector") !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".app-view")`)).toBe(true);
    } finally {
      await size(1280, 800, false);
    }
  }, 120_000);

  test("UX14 the inspector says the time in full, in the region's order and clock; values align cleanly in the 120px grid even with 3,000 fields", async () => {
    await size(390, 844, true);
    try {
      await language("en-GB");
      await visit("root", `/atoms/${ids.june}`);
      expect(await page!.until(`document.querySelector(".inspector") && document.querySelectorAll(".inspector .fields.info .field-row").length >= 2`)).toBe(true);
      const gbInfo = Object.fromEntries(await info());
      expect([gbInfo.Kind, gbInfo.Changed]).toEqual(["Document", "10 June 2026 at 23:20, by avioos"]);
      await language("en-US");
      await page!.reload();
      expect(await page!.until(`document.querySelector(".inspector") && document.querySelectorAll(".inspector .fields.info .field-row").length >= 2`)).toBe(true);
      const usInfo = Object.fromEntries((await info()).map(([name, value]) => [name, value!.replace(/ /g, " ")]));
      expect([usInfo.Kind, usInfo.Changed]).toEqual(["Document", "June 10, 2026 at 11:20 PM, by avioos"]);
      // Left-aligned values in the 120px grid layout on desktop Inspector.
      await size(1280, 800, false);
      await visit("root", `/atoms/${ids.place}`);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name")?.textContent === "fields")`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".inspector dt")].some(t => t.textContent === "Summary")`)).toBe(true);
      const placed = await page!.evaluate<Record<string, { align: string }>>(`Object.fromEntries([...document.querySelectorAll(".inspector .field-row")].map(f => { const name = f.querySelector("dt"), value = f.querySelector("dd"); return [name.textContent, { align: getComputedStyle(value).textAlign }]; }))`);
      expect(placed.Summary).toEqual({ align: "start" });
      expect(placed.Kind).toEqual({ align: "start" });
      // 3,000 fields: drawn, and the page free again, within a second and a half.
      const began = Date.now();
      await size(390, 844, true);
      await page!.go(`${origin}/atoms/${ids.heavy}`);
      expect(await page!.until(`document.querySelectorAll(".inspector .fields.content .field-row").length === 3000`)).toBe(true);
      expect(Date.now() - began).toBeLessThan(1500 * (process.env.CI ? 3 : 1));
    } finally {
      await language("");
      await size(1280, 800, false);
    }
  }, 60_000);

  test("UX17 the source asked for (last, no heading), closed on each atom, none for an atom not got; More hides technical metadata; Open with sheet; names and values as words", async () => {
    await size(1280, 800, false);
    try {
      await language("en-GB");
      await visit("root", `/atoms/${ids.place}`);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name")?.textContent === "fields")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "fields" && document.querySelector(".inspector .inspector-more-part button") !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector .source-part")`)).toBe(true);
      const infoBefore = Object.fromEntries(await info());
      expect(infoBefore.Kind).toBe("Document");
      expect(infoBefore.Changed).toContain(", by avioos");
      expect(infoBefore.Path).toContain("fields");
      expect(infoBefore.ID).toBeUndefined();
      await page!.evaluate(`document.querySelector(".inspector .inspector-more-part button").click()`);
      expect(await page!.until(`document.querySelector(".inspector .source-part .button") !== null`)).toBe(true);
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
      expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".inspector .section-heading")].map(h => h.textContent)`)).toEqual(["Content", "Info"]);
      const contentFields = await page!.evaluate<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll(".inspector .fields.content .field-row")].map(f => [f.querySelector("dt").textContent, f.querySelector("dd").textContent]))`);
      expect(contentFields).toMatchObject({ "Updated by": "ada", "Page count": "3", URL: "https://example.test/a", Done: "Yes", Draft: "No", Due: "2 March 2027", "URL path": "/a", "Line2 text": "x", "JSON URI": "y", "HTML API": "z" });
      expect(contentFields.Sent).toMatch(/^2 March 2027 at \d\d:\d\d$/);
      // Technical details (Created, Created by, ID, Type, Revision, Show source) are now visible after opening More above.
      const infoFields = Object.fromEntries(await info());
      expect(infoFields).toMatchObject({ Kind: "Document", ID: ids.fields, Type: "atom", Revision: "1", "Created by": "avioos" });
      expect(infoFields.Changed).toContain(", by avioos");
      const infoOrder = (await info()).map(([k]) => k);
      expect(infoOrder.slice(-3)).toEqual(["ID", "Type", "Revision"]);
      const quietTech = await page!.evaluate<boolean>(
        `[...document.querySelectorAll(".inspector .fields.info-more .field-row")].slice(-3).every(r => r.querySelector("dd")?.classList.contains("kv-quiet"))`,
      );
      expect(quietTech).toBe(true);
      // MK13: BiDi overrides and C0 controls in name, doc keys/values, and Show source are sanitized/escaped.
      const bidiAtom = await atom!.kernel.create({
        parent_id: await directoryOf((await atom!.kernel.byUrn("user/root"))!.id),
        doc: { name: "invoice\u202efdp.exe", type: "atom.note", ["status\u202e"]: "approved\u202edeneid", note: "hello\u0007\u202eworld" },
      });
      try {
        await page!.go(`${origin}/atoms/${bidiAtom.id}`);
        expect(await clickWhen(page!, `document.querySelector(".inspector .inspector-more-part button")`)).toBe(true);
        expect(await page!.until(`document.querySelector(".inspector .source-part .button") !== null`)).toBe(true);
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
      await page!.go(`${origin}/atoms/${ids.place}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "fields")`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "fields").click()`);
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
      // Another atom: its More and source closed again.
      await page!.go(`${origin}/atoms/${ids.none}`);
      expect(await page!.until(`document.querySelector(".inspector .inspector-more-part button") !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector .source-part")`)).toBe(true);
      await page!.evaluate(`document.querySelector(".inspector .inspector-more-part button").click()`);
      expect(await page!.until(`document.querySelector(".inspector .source-part .button") !== null`)).toBe(true);
      expect(await page!.evaluate(toggle)).toEqual(["Show source", "false", false]);
      // An atom listed and not got (W7): minimal Info (Kind, Path; Type under More), no Content section, no source, no Open in, zero probes for `closed`.
      await visit("ada", "/atoms");
      expect(await page!.until(`[...document.querySelectorAll(".col-row-name")].some(t => t.textContent === "closed")`)).toBe(true);
      expect(await page!.press("closed")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "closed"`)).toBe(true);
      await nextFrames(page!, 4);
      const closedEnc = encodeURIComponent(ids.closed!);
      const w7Probes = await page!.evaluate<string[]>(
        `performance.getEntriesByType("resource").map(e => e.name).filter(u => u.includes(${JSON.stringify(`/atoms/${closedEnc}`)}) || u.includes(${JSON.stringify(`/apps?for=${closedEnc}`)}) || u.includes("/registry/"))`,
      );
      expect(w7Probes).toEqual([]);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector .source-part")`)).toBe(true);
      expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".inspector .section-heading")].map(h => h.textContent)`)).toEqual(["Info"]);
      expect((await info()).map(([k]) => k)).toEqual(["Kind", "Path"]);
      // FL1, AG12: atom written by an agent shows "by an agent" provenance and plain-word "You" / owner in Info.
      const adaDir = await directoryOf(ids.ada!);
      const agentWritten = await atom!.kernel.transaction(
        tx => tx.create({ parent_id: adaDir, doc: { name: "agent-draft", type: "atom.note", note: "hello" } }),
        { agent: "agent-demo-id", for: ids.ada! },
      );
      await visit("ada", `/atoms`);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".col-row")].find(r => r.querySelector(".col-row-name")?.textContent === "agent-draft")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "agent-draft" && document.querySelector(".inspector").innerText.includes("Permissions")`)).toBe(true);
      await page!.evaluate(`document.querySelector(".inspector .inspector-more-part button").click()`);
      expect(await page!.until(`[...document.querySelectorAll(".inspector .fields.info-more dt")].some(dt => dt.textContent === "Created by")`)).toBe(true);
      const agInfo = Object.fromEntries(await info());
      expect(agInfo.Owner).toBeUndefined();
      expect(agInfo["Created by"]).toBe("Agent");
      expect(agInfo.Changed).toContain(", by Agent");
      expect(agInfo.Permissions).toBe("Can view, edit, delete, and share");
      expect(await page!.evaluate<string>(`document.querySelector(".inspector").innerText`)).not.toContain(ids.ada!);
      // FL1: admin inspecting another user's atom under user.directories resolves Owner and actor names (never raw user IDs or "Managed by avioos").
      await visit("root", `/atoms/${adaDir}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "agent-draft")`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "agent-draft").click()`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "agent-draft" && document.querySelector(".inspector").innerText.includes("ada@atom.test")`)).toBe(true);
      await page!.evaluate(`document.querySelector(".inspector .inspector-more-part button").click()`);
      expect(await page!.until(`[...document.querySelectorAll(".inspector .fields.info-more dt")].some(dt => dt.textContent === "Created by")`)).toBe(true);
      const adminViewInfo = Object.fromEntries(await info());
      expect(adminViewInfo.Owner).toBe("ada@atom.test");
      expect(adminViewInfo["Created by"]).toBe("ada@atom.test's agent");
      expect(adminViewInfo.Changed).toContain(", by ada@atom.test's agent");
      expect(adminViewInfo.Permissions).toBe("Can view only");
      expect(await page!.evaluate<string>(`document.querySelector(".inspector").innerText`)).not.toContain(ids.ada!);
      await atom!.kernel.remove(agentWritten.id);
    } finally {
      await language("");
      await size(1280, 800, false);
    }
  }, 60_000);

  test("UX18 going down and up on a phone each starts one slide, from the trailing and the leading edge, in --push; a place, an app and Info start none; none with less motion, without the API, or after a swipe; a press during a slide acts", async () => {
    await size(390, 844, true);
    const moves = () => page!.evaluate<string[]>("window.__moves");
    const list = (name: string) => `[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "${name}")`;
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
      expect(await page!.until(`${list("sub")} && document.querySelector(".main .top-bar-title")?.textContent?.trim() === "bee@atom.test"`)).toBe(true);
      await page!.evaluate(WATCH_MOVES);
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
      expect(await page!.evaluate<string[]>("window.__before")).toEqual(["bee@atom.test", "sub"]);
      const drawn = await page!.evaluate<{ move: string; all: { on: string | null; name: string; ms: number; from: string | null }[] }[]>("window.__drawn");
      const of = (i: number, on: string) => drawn[i]!.all.find(a => a.on === on);
      expect([of(0, "::view-transition-new(root)")?.name, of(0, "::view-transition-old(root)")?.name, of(0, "::view-transition-new(root)")?.ms]).toEqual(["move-from-trailing", "move-to-leading", 300]);
      expect([of(1, "::view-transition-new(root)")?.name, of(1, "::view-transition-old(root)")?.name]).toEqual(["move-from-leading", "move-to-trailing"]);
      // From the trailing edge going down, from the leading edge going up.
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
      // A change of place starts no slide.
      expect(await page!.press("Home")).toBe(true);
      expect(await page!.until(`document.querySelector(".home")`)).toBe(true);
      expect((await moves()).length).toBe(4);
      // A press during a slide ends it and acts: down and back within 100 ms lands on the list.
      await page!.go(`${origin}/atoms/${ids.place}`);
      expect(await page!.until(list("sub"))).toBe(true);
      await page!.evaluate(WATCH_MOVES);
      const tap = async (selector: string) => {
        const at = await page!.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        // mouse-at: the second tap comes while the page slides, within 100 ms; no time to press again
        for (const type of ["mousePressed", "mouseReleased"]) await page!.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
      };
      await page!.evaluate(`document.querySelectorAll(".atoms-phone-list .phone-atom-row").forEach(r => { if (r.querySelector(".phone-atom-name")?.textContent?.trim() === "sub") { r.id = "tap-sub"; r.scrollIntoView({ block: "center" }); } })`);
      await tap("#tap-sub");
      expect(await page!.until("!!document.documentElement.dataset.move")).toBe(true);
      await tap(".main .back");
      expect(await page!.until(`location.pathname === "/atoms/${ids.place}" && ${list("sub")}`)).toBe(true);
      // timer-wait: confirm aborted slide does not move off place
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

  test("unreadable other user shows Someone else in Info, List, bar, and Phone, and their agent shows Someone else's agent", async () => {
    const adaDir = await directoryOf(ids.ada!);
    const byOther = await atom!.kernel.create(
      { parent_id: adaDir, doc: { name: "other-edit.md", type: "atom.file.markdown", text: "from other" } },
      ids.mixed!,
    );
    const byOtherAgent = await atom!.kernel.transaction(
      tx => tx.create({ parent_id: adaDir, doc: { name: "other-agent.md", type: "atom.file.markdown", text: "from agent" } }),
      { agent: "ext-agent-1", for: ids.mixed! },
    );
    try {
      await keepPrefs(atom!.kernel, ids.ada!, { atoms_view: "list" });
      await size(1400, 800, false);
      await visit("ada", "/atoms");
      expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent?.includes("other-edit.md") && r.querySelector(".col-by")?.textContent?.trim() === "Someone else")`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent?.includes("other-agent.md") && Boolean(r.querySelector('.col-by svg rect[rx="4"]')) && r.querySelector(".col-by .by-agent-name")?.textContent?.trim() === "Someone else's agent")`)).toBe(true);

      // Info panel shows "Someone else" and "Someone else's agent".
      expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent?.includes("other-edit.md"))`)).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "other-edit.md" && document.querySelector(".inspector")?.innerText.includes(", by Someone else")`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent?.includes("other-agent.md"))`)).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "other-agent.md" && document.querySelector(".inspector")?.innerText.includes(", by Someone else's agent")`)).toBe(true);

      // Explorer / direct link bar shows "Someone else".
      await keepPrefs(atom!.kernel, ids.ada!, { atoms_view: "explorer" });
      await visit("ada", `/atoms/${byOther.id}`);
      expect(await page!.until(`document.querySelector(".atoms-bar-by")?.textContent?.includes("Someone else") === true`)).toBe(true);

      // Phone list shows "Someone else".
      await size(390, 844, true);
      await visit("ada", "/atoms");
      expect(await page!.until(`[...document.querySelectorAll(".phone-atom-row")].some(r => r.textContent?.includes("other-edit.md") && r.textContent?.includes("Someone else"))`)).toBe(true);
    } finally {
      await atom!.kernel.remove(byOther.id);
      await atom!.kernel.remove(byOtherAgent.id);
      await keepPrefs(atom!.kernel, ids.ada!, { atoms_view: "columns" });
      await size(1280, 800, false);
    }
  }, 60_000);
});

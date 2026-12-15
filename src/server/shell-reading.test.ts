// UX12, UX15, UX16, UX19 (the-shell-for-people.md): Home holds what a person comes back for,
// empty views are designed, one heading for a group, and the dark is designed. In a Chrome with no
// window, with the store's clock set by the test. In CI the browser must be there; elsewhere,
// without one, the test is skipped.

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { chromeOf, openChrome, type Page } from "./testing/chrome";

const chrome = chromeOf();
if (chrome === null && process.env.CI) throw new Error("UX12: CI has no Chrome to check the shell with");
const log: Log = { info: () => {}, error: () => {} };
const ENTRY = "dist/app/esm/index.js";
const MODULE = "export function createApp({ container }) { return { run(props) { container.textContent = props.atom.id; return { dispose() {} }; } }; }\n";

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
const ids: Record<string, Id> = {};

const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const who = /(?:^|; )as=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  if (who !== undefined && ids[who] !== undefined) return { user: ids[who]!, how: "session", session: `${who}-session` };
  return { user: atom!.kernel.byUrn("user/root")!.id, how: "session", session: "a-session" };
};

async function ask(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const raw = body instanceof Uint8Array;
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, "x-test-as": atom!.kernel.byUrn("user/root")!.id };
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom!.port}${path}`, { method, headers, body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

/** A user made by a request, with a directory (A48). */
const user = async (name: string): Promise<Id> => (await ask("POST", "/api/v1/atoms", { parent_id: atom!.kernel.byUrn("users")!.id, doc: { name, type: "atom.user" } })).body.id;
const directoryOf = (who: Id): Id => atom!.kernel.child(atom!.kernel.byUrn("userdirs")!.id, who)!.id;
/** Makes `doc` under `parent` as if at `when`. */
function at(when: Date, parent: Id, name: string, type = "atom"): Id {
  setSystemTime(when);
  try {
    return atom!.kernel.create({ parent_id: parent, doc: { name, type } }).id;
  } finally {
    setSystemTime();
  }
}
const hour = (n: number) => new Date(2026, 5, 10, n, 0, 0);

/** An app published and let by the root, with an icon or none. */
async function app(name: string, icon?: string): Promise<void> {
  // An icon that is there and is no picture: the browser cannot draw it.
  const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }, ...(icon ? [{ path: `package/${icon}`, content: "not a picture" }] : [])]);
  expect((await ask("PUT", `/api/v1/registry/@ux12/${name}/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  const said = { entry: ENTRY, opens: ["atom.folder", "atom"], asks: ["atom.get"], ...(icon ? { icon } : {}) };
  expect((await ask("PUT", `/api/v1/registry/@ux12/${name}/1.0.0`, { kind: "fnet.flow", doc: { app: said }, files: { build: sent.digest } })).status).toBe(201);
  expect((await ask("PUT", `/api/v1/registry/@ux12/${name}/1.0.0/app`, { app: true, opens: ["atom.folder", "atom"], grants: ["atom.get"] })).status).toBe(200);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0" }), log, { askedBy: tested });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;
  // Ada: eight documents changed at hours that do not follow their names, a folder changed last, and
  // one she may not get changed later still.
  ids.ada = await user("ada@atom.test");
  const mine = directoryOf(ids.ada);
  const hours: [string, number][] = [["alpha", 3], ["bravo", 9], ["charlie", 1], ["delta", 7], ["echo", 5], ["foxtrot", 8], ["golf", 2], ["hotel", 7]];
  for (const [name, h] of hours) ids[name] = at(hour(h), mine, name);
  ids.folder = at(hour(11), mine, "a folder", "atom.folder");
  ids.closed = at(hour(12), mine, "closed");
  const list = kernel.create({ parent_id: kernel.byUrn("rbac")!.id, doc: { name: ids.closed, type: "atom.rbac" } });
  kernel.create({ parent_id: list.id, doc: { name: kernel.byUrn("user/root")!.id, type: "atom.rbac.user", role_id: kernel.byUrn("role/owner")!.id } });
  // Many: 120 documents; the six changed last lie past the first page (H15: 100 by name).
  ids.many = await user("many@atom.test");
  const many = directoryOf(ids.many);
  for (let i = 0; i < 120; i++) at(hour(i >= 100 ? 20 : 1), many, `n${String(i).padStart(3, "0")}`);
  // Folders only; nothing; no directory.
  ids.folders = await user("folders@atom.test");
  for (const name of ["Work", "Recipes", "Photos"]) kernel.create({ parent_id: directoryOf(ids.folders), doc: { name, type: "atom.folder" } });
  ids.fresh = await user("fresh@atom.test");
  ids.nodir = kernel.create({ parent_id: kernel.byUrn("users")!.id, doc: { name: "nodir@atom.test", type: "atom.user" } }).id;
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
  test("UX12 Home: its title from the name, one title, taking the focus; In My Atoms, the six changed last of the first page, then folders; a row and All of My Atoms go where Atoms would", async () => {
    await size(1280, 800, false);
    await visit("ada", "/");
    expect(await page!.until(`document.querySelector(".home-title")?.textContent === "ada’s Atom"`)).toBe(true);
    // One title on a wide screen: the top bar draws none.
    expect(await page!.evaluate<boolean>(`!document.querySelector(".main .top-bar-title")`)).toBe(true);
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 6`)).toBe(true);
    expect(await mineRows()).toEqual(["bravo", "foxtrot", "delta", "hotel", "echo", "alpha"]);
    // A row: where Atoms opens it, a step of the history.
    const length = await page!.evaluate<number>("history.length");
    expect(await page!.press("bravo")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${ids.bravo}"`)).toBe(true);
    expect(await page!.evaluate<number>("history.length")).toBe(length + 1);
    // Back to Home by its place: its title takes the focus.
    expect(await page!.press("Home")).toBe(true);
    expect(await page!.until(`document.activeElement?.classList.contains("home-title")`)).toBe(true);
    // All of My Atoms: one's own directory; written /atoms where My Atoms is all.
    expect(await page!.until(`[...document.querySelectorAll(".home button")].some(b => b.textContent === "All of My Atoms")`)).toBe(true);
    expect(await page!.press("All of My Atoms")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".crumbs")?.textContent === "My Atoms"`)).toBe(true);
    // For an administrator, whose first level holds more: the directory itself, not the first level.
    await visit("root", "/");
    expect(await page!.until(`[...document.querySelectorAll(".home button")].some(b => b.textContent === "All of My Atoms")`)).toBe(true);
    expect(await page!.press("All of My Atoms")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${atom!.kernel.byUrn("userdir/root")!.id}"`)).toBe(true);
    // Past the first page: not among them.
    await visit("many", "/");
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 6`)).toBe(true);
    expect((await mineRows()).every(name => Number(name.slice(1)) < 100)).toBe(true);
    // Only folders: the folders, in the store's order; nothing: a line; no directory: no part.
    await visit("folders", "/");
    expect(await page!.until(`document.querySelectorAll(".home .inset .row-title").length === 3`)).toBe(true);
    expect(await mineRows()).toEqual(["Photos", "Recipes", "Work"]);
    await visit("fresh", "/");
    expect(await page!.until(`[...document.querySelectorAll(".home .empty")].some(e => e.textContent === "Nothing is in My Atoms yet.")`)).toBe(true);
    await visit("nodir", "/");
    expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(h => h.textContent)`)).toEqual(["Apps"]);
  }, 60_000);

  test("UX12 on a phone the top bar has no title above Home's; an app with no icon, or one that does not load, shows its capital letter on the tile's tint; an app pressed says what to do next", async () => {
    await size(390, 844, true);
    try {
      await visit("root", "/");
      expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".main .top-bar-title")`)).toBe(true);
      // The apps are listed to who may get their entries (SH7): the root.
      expect(await page!.until(`document.querySelectorAll(".app .tile.letter").length === 2`)).toBe(true);
      const tiles = await page!.evaluate<{ name: string; letter: string; ground: string; ink: string }[]>(`[...document.querySelectorAll(".app")].map(a => { const t = a.querySelector(".tile.letter"); const s = getComputedStyle(t); return { name: a.querySelector(".app-name").textContent, letter: t.textContent, ground: s.backgroundColor, ink: s.color }; })`);
      const tokens = await page!.evaluate<{ tile: string; on: string }>(`(() => { const p = document.createElement("span"); p.style.background = "var(--tile)"; p.style.color = "var(--on-tile)"; document.body.append(p); const s = getComputedStyle(p); const r = { tile: s.backgroundColor, on: s.color }; p.remove(); return r; })()`);
      expect(tiles.map(t => [t.name, t.letter])).toEqual([
        ["editor", "E"],
        ["viewer", "V"],
      ]);
      expect(tiles.every(t => t.ground === tokens.tile && t.ink === tokens.on)).toBe(true);
      // An app pressed: a sheet titled with its name, saying what to do next, its button and Cancel.
      expect(await page!.press("viewer")).toBe(true);
      expect(await page!.until(`document.querySelector(".sheet .sheet-title")?.textContent === "viewer"`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".sheet .app-next").textContent`)).toBe("viewer opens your atoms. Choose one in Atoms, then Open in viewer.");
      expect(await page!.press("Cancel")).toBe(true);
      expect(await page!.until(`!document.querySelector(".sheet")`)).toBe(true);
      expect(await page!.press("viewer")).toBe(true);
      expect(await page!.until(`document.querySelector(".sheet")`)).toBe(true);
      expect(await page!.press("Go to My Atoms")).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${atom!.kernel.byUrn("userdir/root")!.id}" && !document.querySelector(".sheet")`)).toBe(true);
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
  }, 60_000);

  test("UX16 one heading for a group: Atoms' System, Home's parts and ⌘K's groups drawn alike, each the label of its list; no view styles a group's heading of its own", async () => {
    await size(1280, 800, false);
    const styleOf = `(h => { const s = getComputedStyle(h); return [s.fontSize, s.fontWeight, s.color, s.letterSpacing, s.textTransform].join(" "); })`;
    await visit("root", "/atoms");
    expect(await page!.until(`document.querySelector(".section-heading")?.textContent === "System"`)).toBe(true);
    const system = await page!.evaluate<string>(`${styleOf}(document.querySelector(".section-heading"))`);
    expect(await page!.evaluate<boolean>(`(() => { const h = document.querySelector(".section-heading"); return document.querySelector(\`[aria-labelledby="\${h.id}"] ul, ul[aria-labelledby="\${h.id}"]\`) !== null; })()`)).toBe(true);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelectorAll(".home .section-heading").length === 2`)).toBe(true);
    const home = await page!.evaluate<string[]>(`[...document.querySelectorAll(".home .section-heading")].map(${styleOf})`);
    expect(home).toEqual([system, system]);
    expect(system).toContain("none");
    expect(system).not.toContain("uppercase");
    // ⌘K's groups: a group of options in its one listbox, drawn alike.
    // ⌘K on macOS, Ctrl K elsewhere (SC6): one of the two opens it.
    await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); if (!document.querySelector(".find-box")) dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
    expect(await page!.until(`document.querySelector(".find-box input")`)).toBe(true);
    await page!.evaluate(`(() => { const i = document.querySelector(".find-box input"); i.value = "a"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    expect(await page!.until(`document.querySelector('[role="listbox"] [role="group"] .section-heading')`)).toBe(true);
    const find = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="listbox"] [role="group"] .section-heading')].map(${styleOf})`);
    expect(new Set(find)).toEqual(new Set([system]));
    // No stylesheet of a view keeps a rule for a group's heading.
    const views = join(import.meta.dir, "..", "shell", "views");
    const kept = readdirSync(views).filter(file => file.endsWith(".css") && /\.(list-heading|section-title|find-group-label|section-heading)\b/.test(readFileSync(join(views, file), "utf8").replace(/\.home \.section-heading \{[^}]*padding[^}]*\}/, "")));
    expect(kept).toEqual([]);
  }, 60_000);

  test("UX19 the avatar is the same quiet monogram in the light and the dark", async () => {
    await size(1280, 800, false);
    for (const value of ["light", "dark"] as const) {
      await scheme(value);
      await visit("ada", "/");
      expect(await page!.until(`document.querySelector(".avatar")`)).toBe(true);
      const [avatar, tokens] = await page!.evaluate<[string[], string[]]>(`(() => { const a = getComputedStyle(document.querySelector(".avatar")); const p = document.createElement("span"); p.style.background = "var(--selected)"; p.style.color = "var(--ink)"; document.body.append(p); const s = getComputedStyle(p); const r = [[a.backgroundColor, a.color], [s.backgroundColor, s.color]]; p.remove(); return r; })()`);
      expect([value, avatar]).toEqual([value, tokens]);
    }
    await scheme("light");
  }, 60_000);
});

// MK1 to MK13 (the-shell-changes-atoms.md): the shell makes a folder, renames, moves and deletes
// atoms, where it may, in sheets that ask well and say what came of it. In a Chrome with no
// window. In CI the browser must be there; elsewhere, without one, the test is skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, pressMouse, requireChromeInCi, resize, shellReady, untilLaidOut, type Page } from "./testing/chrome";
import { keepPrefs } from "./yours/prefs";

const chrome = chromeOf();
requireChromeInCi(chrome, "MK: CI has no Chrome to check the shell with");
const log: Log = { info: () => {}, error: () => {} };

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
const ids: Record<string, Id> = {};

const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const who = /(?:^|; )as=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  if (who !== undefined && ids[who] !== undefined) return { user: ids[who]!, how: "session", session: `${who}-session` };
  return { user: ids.root!, how: "session", session: "a-session" };
};

async function ask(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, "x-test-as": (await atom!.kernel.byUrn("user/root"))!.id };
  if (body !== undefined) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom!.port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

/** A user made by a request, with a directory of their own (A48), whose owner they are. */
const user = async (name: string): Promise<Id> => (await ask("POST", "/api/v1/atoms", { parent_id: (await atom!.kernel.byUrn("users"))!.id, doc: { name, type: "atom.user" } })).body.id;
const directoryOf = async (who: Id): Promise<Id> => (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, who))!.id;
const make = async (parent: Id | null, name: string, type = "atom.folder", more: Record<string, unknown> = {}): Promise<Id> => (await atom!.kernel.create({ parent_id: parent, doc: { name, type, ...more } })).id;
async function role(name: string, permissions: string[]): Promise<Id> {
  const kernel = atom!.kernel;
  const made = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name, type: "atom.role" } });
  for (const permission of permissions) await kernel.create({ parent_id: made.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
  return made.id;
}
async function grant(atomId: Id, who: Id, roleId: Id): Promise<void> {
  const kernel = atom!.kernel;
  const lists = (await kernel.byUrn("rbac"))!;
  const list = (await kernel.child(lists.id, atomId)) ?? (await kernel.create({ parent_id: lists.id, doc: { name: atomId, type: "atom.rbac" } }));
  await kernel.create({ parent_id: list.id, doc: { name: who, type: "atom.rbac.user", role_id: roleId } });
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: standingAskers(() => atom!.kernel, tested) });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;
  ids.root = (await kernel.byUrn("user/root"))!.id;
  // Ada's own atoms: a folder with a document, an empty folder, a folder with a folder in it.
  ids.ada = await user("ada@atom.test");
  const mine = (ids.mine = await directoryOf(ids.ada));
  ids.work = await make(mine, "Work");
  ids.report = await make(ids.work, "Report", "atom", { pages: 3 });
  ids.notes = await make(ids.work, "Notes", "atom");
  ids.taken = await make(ids.work, "New folder");
  ids.empty = await make(mine, "Empty");
  ids.photos = await make(mine, "Photos");
  ids.trip = await make(ids.photos, "Trip");
  await make(ids.trip, "Day one", "atom");
  ids.letters = await make(mine, "Letters", "atom");
  await make(ids.letters, "Page", "atom");
  ids.odd = await make(mine, "odd");
  ids.loose = await make(mine, "Loose", "atom");
  ids.many = await make(mine, "Many folders");
  for (let i = 1; i <= 30; i++) await make(ids.many, `Folder ${String(i).padStart(2, "0")}`);
  ids.long = await make(mine, "A folder whose name is far longer than any phone's top bar can hold whole");
  // One ada may list and not get (W7).
  ids.closed = await make(mine, "closed", "atom");
  const lister = await role("lister", ["atom.list"]);
  const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: ids.closed, type: "atom.rbac" } });
  await kernel.create({ parent_id: list.id, doc: { name: ids.root, type: "atom.rbac.user", role_id: (await kernel.byUrn("role/owner"))!.id } });
  await kernel.create({ parent_id: list.id, doc: { name: ids.ada, type: "atom.rbac.user", role_id: lister } });
  // A root that is not the seed's, shared: bob may read, cem may edit, dee may edit and share.
  ids.bob = await user("bob@atom.test");
  ids.cem = await user("cem@atom.test");
  ids.dee = await user("dee@atom.test");
  for (const uid of [ids.root!, ids.ada!, ids.bob!, ids.cem!, ids.dee!]) {
    await keepPrefs(kernel, uid, { atoms_view: "columns" });
  }
  const viewing = await role("viewing", ["atom.get", "atom.list"]);
  const editing = await role("editing", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  const sharing = await role("sharing", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "atom.share"]);
  ids.team = await make(null, "Team");
  ids.plans = await make(ids.team, "Plans");
  ids.q3 = await make(ids.plans, "Q3", "atom");
  // Below Plans, a folder of its own list that dee may not delete (P22).
  ids.locked = await make(ids.plans, "Locked");
  await grant(ids.locked, ids.root, (await kernel.byUrn("role/owner"))!.id);
  await grant(ids.locked, ids.dee, viewing);
  ids.stray = await make(ids.team, "stray-dir", "atom.user.directory");
  await grant(ids.team, ids.root, (await kernel.byUrn("role/owner"))!.id);
  await grant(ids.team, ids.bob, viewing);
  await grant(ids.team, ids.cem, editing);
  await grant(ids.team, ids.dee, sharing);
  // Below a root of the seed: a folder an administrator could change over the API.
  ids.underTriggers = await make((await kernel.byUrn("triggers"))!.id, "kept-here");
  page = await openChrome(chrome);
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
const phone = () => size(390, 844, true);
const wide = () => size(1280, 800, false);
const visit = async (who: string, path: string) => {
  await page!.go(origin);
  await as(who);
  await page!.go(`${origin}${path}`);
};
const isolates = (text: string) => text.replace(/[⁨⁩]/g, "");
const openInspectorMenu = async () => {
  expect(await clickWhen(page!, `document.querySelector('[data-live-id="inspector:actions"]')`)).toBe(true);
  expect(await page!.until(`document.querySelector('[role="menu"], dialog.atom-phone-sheet[open]') !== null`)).toBe(true);
};
const pressInspectorAction = async (label: string) => {
  await openInspectorMenu();
  expect(await clickWhen(page!, `[...document.querySelectorAll('.atom-menu-item, dialog.atom-phone-sheet[open] button')].find(el => (el.textContent || "").trim().includes(${JSON.stringify(label)}))`)).toBe(true);
};
/** The inspector's action menu items (Rename, Move to…, Move to Bin), in their order. */
const actions = async () => {
  if (!(await page!.evaluate<boolean>(`document.querySelector('[data-live-id="inspector:actions"]') !== null`))) return [];
  await openInspectorMenu();
  const items = await page!.evaluate<string[]>(`[...document.querySelectorAll('.atom-menu-item, dialog.atom-phone-sheet[open] button')].map(el => (el.querySelector('.atom-menu-label')?.textContent ?? el.textContent ?? "").trim()).filter(t => t === "Rename" || t === "Move to…" || t === "Move to Bin")`);
  await page!.evaluate(`document.querySelector('.atom-menu-backdrop')?.click(); document.querySelector('dialog.atom-phone-sheet[open] .atom-phone-cancel')?.click();`);
  await page!.until(`!document.querySelector('.atom-menu, dialog.atom-phone-sheet[open]')`);
  return items;
};
const inspected = (name: string) => `document.querySelector(".inspector-name")?.textContent === ${JSON.stringify(name)}`;
const rowsOf = (where: string) => page!.evaluate<string[]>(`[...document.querySelectorAll("${where} .col-row-name, ${where} .phone-atom-name, ${where} .row-title")].map(t => t.textContent)`);
const sheet = () => page!.evaluate<{ title: string; under: string | null; field: string | null; error: string | null; line: string | null } | null>(`(() => { const d = document.querySelector("dialog[open]"); if (!d) return null; return { title: d.querySelector(".sheet-title")?.textContent ?? "", under: d.querySelector(".sheet-under")?.textContent ?? null, field: d.querySelector("input")?.value ?? null, error: d.querySelector(".field-error")?.textContent || null, line: d.querySelector(".sheet-line")?.textContent ?? null }; })()`);
const pressIn = (label: string) => page!.evaluate<boolean>(`(() => { const b = [...document.querySelectorAll("dialog[open] button")].find(b => (b.textContent || "").trim().startsWith(${JSON.stringify(label)}) || (b.getAttribute("aria-label") || "").startsWith(${JSON.stringify(label)})); if (!b || b.disabled) return false; b.click(); return true; })()`);
const type = (text: string) => page!.evaluate(`(() => { const i = document.querySelector("dialog[open] input"); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
const enter = () => page!.evaluate(`document.querySelector("dialog[open] form").requestSubmit()`);
const gone = () => page!.until(`!document.querySelector("dialog[open]")`);

describe.skipIf(chrome === null)("the shell changes atoms (MK1 to MK13)", () => {
  test("MK1 MK2 MK8 actions only where the shell changes and the permission is held, in their place and order", async () => {
    await wide();
    try {
      // As an administrator, for whom can holds there: none on System, below triggers, on a directory, on one listed and not got.
      for (const id of [(await atom!.kernel.byUrn("system"))!.id, ids.underTriggers!, ids.mine!, ids.stray!]) {
        await visit("root", `/atoms/${id}`);
        expect(await page!.until(`document.querySelector(".inspector-name")`)).toBe(true);
        await nextFrames(page!);
        expect(await page!.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.includes("/api/v1/atoms/${id}/can/")).length`)).toBe(0);
        expect(await actions()).toEqual([]);
        expect(await page!.evaluate<boolean>(`!document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      }
      // Ada's own atoms: all three actions in place inside the single "…" menu (Move to Bin in danger style).
      await visit("ada", `/atoms/${ids.work}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "Report")`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "Report").click()`);
      expect(await page!.until(inspected("Report"))).toBe(true);
      expect(await page!.until(`document.querySelector('[data-live-id="inspector:actions"]') !== null`)).toBe(true);
      expect(await actions()).toEqual(["Rename", "Move to…", "Move to Bin"]);
      await openInspectorMenu();
      const placed = await page!.evaluate<{ tall: boolean; danger: boolean }>(`(() => {
        const rows = [...document.querySelectorAll(".atom-menu-item")].filter(el => ["Rename", "Move to…", "Move to Bin"].includes((el.querySelector(".atom-menu-label")?.textContent ?? "").trim()));
        return { tall: rows.length === 3 && rows.every(r => r.getBoundingClientRect().height >= 28 && r.getBoundingClientRect().height <= 56), danger: rows[2]?.classList.contains("danger") === true };
      })()`);
      expect(placed).toEqual({ tall: true, danger: true });
      await page!.evaluate(`document.querySelector('.atom-menu-backdrop')?.click()`);
      await page!.until(`!document.querySelector('.atom-menu')`);
      // Listed and not got (W7): none.
      await visit("ada", `/atoms`);
      expect(await page!.until(`[...document.querySelectorAll(".col-row-name")].some(t => t.textContent === "closed")`)).toBe(true);
      expect(await page!.press("closed")).toBe(true);
      expect(await page!.until(inspected("closed"))).toBe(true);
      await nextFrames(page!);
      expect(await page!.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.includes("/api/v1/atoms/${ids.closed}/can/")).length`)).toBe(0);
      expect(await actions()).toEqual([]);
      // Below a root that is not the seed's: who may only read, none; who may edit, Rename alone; who may also share, all.
      const offered = async (who: string) => {
        await visit(who, `/atoms/${ids.plans}`);
        expect(await page!.until(inspected("Plans"))).toBe(true);
        expect(await page!.until(`(() => { const names = performance.getEntriesByType("resource").map(e => e.name); return ["atom.edit", "atom.delete", "atom.share"].every(p => names.some(n => n.includes("/api/v1/atoms/${ids.plans}/can/" + p))); })()`)).toBe(true);
        await nextFrames(page!);
        return actions();
      };
      expect(await offered("bob")).toEqual([]);
      expect(await offered("cem")).toEqual(["Rename"]);
      expect(await offered("dee")).toEqual(["Rename", "Move to…", "Move to Bin"]);
      // One's own directory: none (A49), though Ada holds every permission on it.
      await visit("ada", `/atoms`);
      expect(await page!.until(`document.querySelector(".inspector-pane .inspector-name")`)).toBe(true);
      await nextFrames(page!);
      expect(await page!.evaluate<number>(`performance.getEntriesByType("resource").filter(e => /\\/can\\/(atom\\.edit|atom\\.delete|atom\\.share)$/.test(e.name)).length`)).toBe(0);
      expect(await actions()).toEqual([]);
      // New folder: in the columns' top bar for one who may create; never for one who may only read.
      await visit("bob", `/atoms/${ids.plans}`);
      expect(await page!.until(inspected("Plans"))).toBe(true);
      expect(await page!.until(`performance.getEntriesByType("resource").some(e => e.name.includes("/api/v1/atoms/${ids.plans}/can/atom.create"))`)).toBe(true);
      await nextFrames(page!);
      expect(await page!.evaluate<boolean>(`!document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      await visit("ada", `/atoms`);
      expect(await page!.until(`document.querySelector('.top-bar button[aria-label="New"]') !== null`)).toBe(true);
    } finally {
      await wide();
    }
  }, 120_000);

  test("MK3 a name typed as the first free name arrives is kept, neither written over nor selected", async () => {
    ids.fay = await user("fay@atom.test");
    const folder = await make(await directoryOf(ids.fay), "House");
    await wide();
    await visit("fay", `/atoms/${folder}`);
    // Also a name that begins like the one the sheet would fill in.
    for (const typed of ["New folder", "Electrical"]) {
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll('[role="menuitem"]')].some(b => b.textContent?.trim() === "New folder")`)).toBe(true);
      // From the request on, what a drawing leaves for the next frame (Preact's effects, with its own 35 ms limit) is held.
      // What the sheet's opening left runs before the answer is given; the first drawing after the answer is followed at
      // once by the typed name, before anything else is drawn.
      await page!.evaluate(`(() => {
        const later = window.setTimeout.bind(window), frame = window.requestAnimationFrame.bind(window), ask = window.fetch;
        const held = [];
        let answered = false;
        window.__typed = null;
        const type = () => {
          const field = document.querySelector("dialog[open] input");
          window.__typed = field.value;
          field.value = ${JSON.stringify(typed)};
          field.dispatchEvent(new Event("input", { bubbles: true }));
          window.requestAnimationFrame = frame;
          window.setTimeout = later;
          later(() => { for (const run of held) run(performance.now()); });
        };
        window.fetch = async (...args) => {
          if (!String(args[0]?.url ?? args[0]).includes("/children?fields=light") || !document.querySelector("dialog[open] input")) return ask(...args);
          window.fetch = ask;
          window.requestAnimationFrame = () => 0;
          window.setTimeout = (run, ms, ...rest) => {
            if (ms !== 35) return later(run, ms, ...rest);
            held.push(run);
            if (answered && window.__typed === null) { window.__typed = undefined; queueMicrotask(type); }
            return 0;
          };
          const answer = await ask(...args);
          // One started before the hold ends within a frame; those held are run until none is left.
          await new Promise(done => frame(() => later(done)));
          while (held.length > 0) {
            for (const run of held.splice(0)) run(performance.now());
            await new Promise(done => later(done));
          }
          answered = true;
          return answer;
        };
      })()`);
      expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.trim() === "New folder")`)).toBe(true);
      expect(await page!.until(`typeof window.__typed === "string"`)).toBe(true);
      // The first free name was not there yet as the name was typed.
      expect(await page!.evaluate<string>(`window.__typed`)).toBe("");
      expect(await page!.until(`[...document.querySelectorAll("dialog[open] button")].some(b => b.textContent === "Create" && !b.disabled)`)).toBe(true);
      await nextFrames(page!, 3);
      expect(await page!.evaluate(`(() => { const field = document.querySelector("dialog[open] input"); return { value: field.value, selected: field.selectionEnd - field.selectionStart }; })()`)).toEqual({ value: typed, selected: 0 });
      expect(await page!.press("Create")).toBe(true);
      expect(await gone()).toBe(true);
      expect(await atom!.kernel.child(folder, typed)).not.toBeNull();
    }
  }, 60_000);

  test("MK3 MK4 MK9 MK12 a folder made from phone top bar, from an empty folder and from the columns; names asked well", async () => {
    await phone();
    try {
      await visit("ada", `/atoms/${ids.work}`);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "Report")`)).toBe(true);
      const at = await page!.evaluate<string>("location.pathname");
      // Phone top bar has New (+) button opening New file / New folder sheet, and More options sheet with About.
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll("dialog.atom-phone-sheet[open] button")].find(b => b.textContent?.trim() === "New folder")`)).toBe(true);
      // A modal form, saying where, its field the first free name, selected and focused.
      expect(await page!.until(`document.querySelector("dialog[open] input")?.value === "New folder 2"`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector("dialog[open]").matches(":modal")`)).toBe(true);
      await expectFocus(page!, `document.activeElement === document.querySelector("dialog[open] input")`);
      expect(isolates((await sheet())!.under!)).toBe("In “Work”");
      // MK4: empty on Enter, too long, taken: said under the field, the text kept.
      await type("   ");
      await enter();
      expect(await page!.until(`document.querySelector("dialog[open] .field-error")?.textContent === "A name is needed."`)).toBe(true);
      await type("é".repeat(200));
      await enter();
      expect(await page!.until(`document.querySelector("dialog[open] .field-error")?.textContent === "This name is too long."`)).toBe(true);
      // A person's press on Create with an empty name: said, and the field keeps the focus.
      await type("");
      await pressMouse(page!, `[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Create")`);
      expect(await page!.until(`document.querySelector("dialog[open] .field-error")?.textContent === "A name is needed." && document.activeElement === document.querySelector("dialog[open] input")`)).toBe(true);
      await type("Notes");
      await enter();
      // The name isolated in the sheet's sentence (MK13).
      expect(await page!.until(`document.querySelector("dialog[open] .field-error")?.textContent === "“\u2068Notes\u2069” is already used here. Choose another name."`)).toBe(true);
      expect((await sheet())!.field).toBe("Notes");
      expect(await page!.evaluate<boolean>(`document.querySelector("dialog[open] input").getAttribute("aria-invalid") === "true"`)).toBe(true);
      // Made: in its place in the API's order, said; the view not gone into.
      await type("  Archive ");
      await enter();
      expect(await gone()).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "Archive")`)).toBe(true);
      expect(await rowsOf(".atoms-phone-list")).toEqual(["Archive", "New folder", "Notes", "Report"]);
      expect(await page!.evaluate<string>("location.pathname")).toBe(at);
      expect(await page!.until(`document.querySelector(".main ~ div[role=status], [role=status].visually-hidden")?.textContent.includes("was created.")`)).toBe(true);
      // An empty folder's view: New folder under its words.
      await page!.go(`${origin}/atoms/${ids.empty}`);
      expect(await page!.until(`[...document.querySelectorAll(".empty-view button")].some(b => b.textContent === "New folder")`)).toBe(true);
      expect(await page!.press("New folder")).toBe(true);
      expect(await page!.until(`document.querySelector("dialog[open] input")?.value === "New folder"`)).toBe(true);
      await page!.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
      expect(await gone()).toBe(true);
      // Columns: made from the top bar (+ New -> New folder), and chosen as a press chooses it.
      await wide();
      await page!.go(`${origin}/atoms/${ids.photos}`);
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.trim() === "New folder")`)).toBe(true);
      expect(await page!.until(`document.querySelector("dialog[open] input")?.value === "New folder"`)).toBe(true);
      expect(isolates((await sheet())!.under!)).toBe("In “Photos”");
      await enter();
      expect(await page!.until(`document.querySelector(".inspector-pane .inspector-name")?.textContent === "New folder"`)).toBe(true);
      expect(await page!.until(`document.querySelector(".column.last .col-row.selected .col-row-name")?.textContent === "New folder"`)).toBe(true);
    } finally {
      await wide();
    }
  }, 120_000);

  test("MK5 MK13 a rename shown wherever the atom is; another's change kept, another's rename said", async () => {
    await wide();
    await visit("ada", `/atoms/${ids.work}`);
    expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "Report")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "Report").click()`);
    await pressInspectorAction("Rename");
    expect(await page!.until(`document.querySelector("dialog[open] input")?.value === "Report"`)).toBe(true);
    expect(isolates((await sheet())!.title)).toBe("Rename “Report”");
    // Unchanged, it may not be pressed.
    expect(await page!.evaluate<boolean>(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Rename").disabled`)).toBe(true);
    // Another changes another field meanwhile: kept, the rename sent again unseen.
    const before = (await atom!.kernel.get(ids.report!))!;
    await atom!.kernel.update(ids.report!, { doc: { ...before.doc, pages: 4 } });
    await type("Annual report");
    await enter();
    expect(await gone()).toBe(true);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "Annual report"`)).toBe(true);
    expect((await atom!.kernel.get(ids.report!))!.doc).toMatchObject({ name: "Annual report", pages: 4 });
    // Shown wherever it is: its row in the column and inspector; the focus back on Rename.
    expect(await page!.until(`[...document.querySelectorAll(".column .col-row-name")].some(t => t.textContent === "Annual report")`)).toBe(true);
    expect(await page!.until(`document.activeElement?.dataset.liveId === "inspector:actions"`)).toBe(true);
    // So also where nothing had the focus when the sheet opened, as after a click in Safari: the title does not take it.
    await page!.evaluate(`document.activeElement.blur()`);
    await page!.evaluate(`window.__got = []; document.addEventListener("focusin", e => window.__got.push(e.target.dataset?.liveId ?? e.target.tagName))`);
    await pressInspectorAction("Rename");
    expect(await page!.until(`document.querySelector("dialog[open] input")?.value === "Annual report"`)).toBe(true);
    await type("Yearly report");
    await enter();
    expect(await gone()).toBe(true);
    expect(await page!.until(`window.__got.includes("inspector:actions")`)).toBe(true);
    await nextFrames(page!, 2);
    await expectFocus(page!, `document.activeElement?.dataset.liveId === "inspector:actions"`);
    // Another renames it while the sheet is open: said, what was typed kept, the next press renames it.
    await pressInspectorAction("Rename");
    expect(await page!.until(`document.querySelector("dialog[open] input")`)).toBe(true);
    const now = (await atom!.kernel.get(ids.report!))!;
    await atom!.kernel.update(ids.report!, { doc: { ...now.doc, name: "Their report" } });
    await type("My report");
    await enter();
    expect(await page!.until(`document.querySelector("dialog[open] .field-error")?.textContent.includes("Someone renamed this")`)).toBe(true);
    expect((await sheet())!.error!).toBe("Someone renamed this “⁨Their report⁩” while you were here.");
    expect((await sheet())!.field).toBe("My report");
    await enter();
    expect(await gone()).toBe(true);
    expect((await atom!.kernel.get(ids.report!))!.doc.name).toBe("My report");
    // The same from a row's menu, whose atom comes without its doc: another's name is said, never written over unseen.
    await page!.evaluate(`(() => {
      const row = [...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "Notes");
      const at = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: at.left + 80, clientY: at.top + 12 }));
    })()`);
    expect(await clickWhen(page!, `[...document.querySelectorAll(".atom-menu-item")].find(b => (b.textContent || "").trim().includes("Rename"))`)).toBe(true);
    expect(await page!.until(`document.querySelector("dialog[open] input")?.value === "Notes"`)).toBe(true);
    const notes = (await atom!.kernel.get(ids.notes!))!;
    await atom!.kernel.update(ids.notes!, { doc: { ...notes.doc, name: "Their notes" } });
    await type("My notes");
    await enter();
    expect(await page!.until(`document.querySelector("dialog[open] .field-error")?.textContent.includes("Someone renamed this")`)).toBe(true);
    expect((await atom!.kernel.get(ids.notes!))!.doc.name).toBe("Their notes");
    await enter();
    expect(await gone()).toBe(true);
    expect((await atom!.kernel.get(ids.notes!))!.doc.name).toBe("My notes");
    await atom!.kernel.update(ids.notes!, { doc: notes.doc });
    // MK13: a name of someone's text, shown as signs, isolated, never the sheet's own words.
    const odd = (await atom!.kernel.get(ids.odd!))!;
    await atom!.kernel.update(ids.odd!, { doc: { ...odd.doc, name: "Notes”?\n\nOnly yours.‮" } });
    await page!.go(`${origin}/atoms/${ids.odd}`);
    await pressInspectorAction("Rename");
    expect(await page!.until(`document.querySelector("dialog[open] .sheet-title")`)).toBe(true);
    const title = (await sheet())!.title;
    expect(title.startsWith("Rename “⁨")).toBe(true);
    expect(title).toContain("␊␊");
    expect(title).toContain("‹U+202E›");
    expect(title).not.toContain("\n");
    await page!.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
    expect(await gone()).toBe(true);
  }, 120_000);

  test("MK6 a move into another folder: the list without it, its Banner and Show; Move here not pressable with its reasons; who can see it may change", async () => {
    await phone();
    try {
      await visit("ada", `/atoms/${ids.notes}`);
      await pressInspectorAction("Move to…");
      // It begins in its own folder: Move here not pressable, nothing said.
      expect(await page!.until(`document.querySelector("dialog[open] .move-heading")?.textContent.includes("Work")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Move here").disabled`)).toBe(true);
      expect((await sheet())!.line).toBeNull();
      // Up to My Atoms, then into Photos: who can see it may change.
      expect(await page!.evaluate<boolean>(`(document.querySelector("dialog[open] .move-up").click(), true)`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("dialog[open] .row-title")].some(t => t.textContent.includes("Photos"))`)).toBe(true);
      expect(await page!.evaluate<boolean>(`([...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent.includes("Photos")).click(), true)`)).toBe(true);
      expect(await page!.until(`document.querySelector("dialog[open] .move-heading")?.textContent.includes("Photos") && !document.querySelector("dialog[open] .waiting")`)).toBe(true);
      expect(await page!.until(`!![...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Move here" && !b.disabled)`)).toBe(true);
      expect(isolates((await sheet())!.line!)).toBe("Who can see it may change to who can see “Photos”, unless it is shared on its own.");
      expect(await pressIn("Move here")).toBe(true);
      expect(await gone()).toBe(true);
      // The list it was moved from, without it, and the Banner with its Show.
      expect(await page!.until(`location.pathname === "/atoms/${ids.work}" && ![...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "Notes")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".moved-banner .banner-text")`)).toBe(true);
      expect(isolates(await page!.evaluate<string>(`document.querySelector(".moved-banner .banner-text").textContent`))).toBe("Moved to “Photos”.");
      expect((await atom!.kernel.get(ids.notes!))!.parent_id).toBe(ids.photos!);
      expect(await page!.press("Show")).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${ids.notes}"`)).toBe(true);
      // Under itself: not pressable, said why.
      await page!.go(`${origin}/atoms/${ids.photos}`);
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector("dialog[open]")`)).toBe(true);
      expect(await pressIn("Info")).toBe(true);
      await pressInspectorAction("Move to…");
      expect(await page!.until(`[...document.querySelectorAll("dialog[open] .row-title")].some(t => t.textContent.includes("Photos"))`)).toBe(true);
      expect(await page!.evaluate<boolean>(`([...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent.includes("Photos") && r.textContent.includes("moving")) !== undefined)`)).toBe(true);
      // Pressed, it opens nothing: the sheet stays where it is.
      const where = await page!.evaluate<string>(`document.querySelector("dialog[open] .move-heading").textContent`);
      await page!.evaluate(`[...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent.includes("moving")).click()`);
      await nextFrames(page!);
      expect(await page!.evaluate<string>(`document.querySelector("dialog[open] .move-heading").textContent`)).toBe(where);
      expect(await page!.evaluate<boolean>(`([...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent.includes("Trip")) === undefined)`)).toBe(true);
    } finally {
      await page!.evaluate(`document.querySelector("dialog[open] .sheet-cancel")?.click()`);
      await wide();
    }
  }, 120_000);

  test("MK7 MK10 MK11 MK12 Move to Bin acts immediately with Undo, steps up cleanly (Back not to it), and refuses for protected children", async () => {
    await phone();
    try {
      await visit("ada", `/atoms/${ids.trip}`);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "Day one")`)).toBe(true);
      const day = (await atom!.kernel.children(ids.trip!, { limit: 10 })).atoms[0]!.id;
      await page!.go(`${origin}/atoms/${day}`);
      await pressInspectorAction("Move to Bin");
      // MK7, MK11: immediate Bin move with Undo toast; steps up to parent folder; Back does not lead back to it.
      expect(await page!.until(`location.pathname === "/atoms/${ids.trip}" && document.querySelector(".bin-toast .bin-toast-undo") !== null`)).toBe(true);
      expect(await atom!.kernel.get(day)).toBeNull();
      await page!.evaluate(`window.__beforeBack = true; window.__backPop = false; window.addEventListener("popstate", () => { window.__backPop = true; }, { once: true }); history.back()`);
      expect(await page!.until(`(!window.__beforeBack && document.readyState === "complete") || window.__backPop`)).toBe(true);
      await nextFrames(page!);
      expect(await page!.evaluate<string>("location.pathname")).not.toBe(`/atoms/${day}`);
      // MK10: refused for something below (P22): said in banner, nothing deleted.
      await wide();
      await visit("dee", `/atoms/${ids.plans}`);
      expect(await page!.until(inspected("Plans"))).toBe(true);
      await pressInspectorAction("Move to Bin");
      expect(await page!.until(`(document.querySelector(".banner.failure")?.textContent ?? "").includes("Nothing was deleted.")`)).toBe(true);
      expect(await atom!.kernel.get(ids.plans!)).not.toBeNull();
    } finally {
      await wide();
    }
  }, 120_000);

  test("MK12 a phone's top bar keeps its controls clear of a long folder title", async () => {
    await phone();
    try {
      await visit("ada", `/atoms/${ids.long}`);
      expect(await page!.until(`document.querySelector(".main .top-bar .top-bar-title") !== null && document.querySelector('.top-bar button[aria-label="More"]') !== null`)).toBe(true);
      expect(await untilLaidOut(page!, ".main .top-bar .top-bar-title")).toBe(true);
      const clear = await page!.evaluate<boolean>(`(() => {
        const title = document.querySelector(".main .top-bar .top-bar-title").getBoundingClientRect();
        const end = document.querySelector(".main .top-bar .top-bar-end").getBoundingClientRect();
        return title.right <= end.left + 1;
      })()`);
      expect(clear).toBe(true);

      // Long right-to-left folder name at 390 px keeps its first letter inside the title box and uses <bdi dir="auto">.
      const rtlName = "תמונות משפחה קיץ 2026 משותפות עם כולם ועוד הרבה מאוד מילים כדי לחתוך";
      const rtlId = await make(ids.work!, rtlName);
      await visit("ada", `/atoms/${rtlId}`);
      expect(await page!.until(`document.querySelector(".main .top-bar .top-bar-title bdi[dir='auto']") !== null`)).toBe(true);
      await nextFrames(page!, 2);
      const rtlCheck = await page!.evaluate<{ firstInside: boolean; clipped: boolean; overflow: string }>(`(() => {
        const bdi = document.querySelector(".main .top-bar .top-bar-title bdi");
        const br = bdi.getBoundingClientRect();
        const range = document.createRange();
        const tn = bdi.firstChild;
        range.setStart(tn, 0);
        range.setEnd(tn, 1);
        const fr = range.getBoundingClientRect();
        const cs = getComputedStyle(bdi);
        return {
          firstInside: fr.left >= br.left - 1 && fr.right <= br.right + 1,
          clipped: bdi.scrollWidth > bdi.clientWidth,
          overflow: cs.overflowX,
        };
      })()`);
      expect(rtlCheck.firstInside).toBe(true);
      expect(rtlCheck.clipped).toBe(true);
      expect(rtlCheck.overflow).toBe("hidden");

      // Two folders sharing a long prefix stay whole inside New file and New folder (.sheet-under) at 390 px.
      for (const fullName of [
        "Family photos summer 2026 shared with everyone",
        "Family photos summer 2026 only for me",
      ]) {
        const fid = await make(ids.work!, fullName);
        await visit("ada", `/atoms/${fid}`);
        expect(await page!.until(`document.querySelector('.top-bar button[aria-label="New"]') !== null`)).toBe(true);
        for (const item of ["New file", "New folder"]) {
          expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
          expect(await page!.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
          expect(await pressIn(item)).toBe(true);
          expect(await page!.until(`document.querySelector("dialog[open] .sheet-under") !== null`)).toBe(true);
          const underCheck = await page!.evaluate<{ text: string; fits: boolean; wrap: string }>(`(() => {
            const el = document.querySelector("dialog[open] .sheet-under");
            const s = document.querySelector("dialog[open] .sheet");
            return {
              text: el.textContent ?? "",
              fits: el.getBoundingClientRect().right <= s.getBoundingClientRect().right + 1 && el.scrollWidth <= el.clientWidth + 1,
              wrap: getComputedStyle(el).overflowWrap,
            };
          })()`);
          expect(underCheck.text).toContain(fullName);
          expect(underCheck.fits).toBe(true);
          expect(underCheck.wrap).toBe("anywhere");
          await page!.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
          expect(await gone()).toBe(true);
        }
      }
    } finally {
      await wide();
    }
  }, 60_000);

  test("MK10 an atom gone while its sheet is open: one sentence, OK, the list it was in", async () => {
    await wide();
    const doomed = await make(ids.work!, "Doomed", "atom");
    await visit("ada", `/atoms/${ids.work}`);
    expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "Doomed")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "Doomed").click()`);
    await pressInspectorAction("Rename");
    expect(await page!.until(`document.querySelector("dialog[open] input")`)).toBe(true);
    await atom!.kernel.remove(doomed);
    await type("Saved");
    await enter();
    expect(await page!.until(`document.querySelector("dialog[open] .sheet-title")?.textContent === "What you were viewing is no longer available."`)).toBe(true);
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll("dialog[open] button")].map(b => b.textContent)`)).toEqual(["OK"]);
    expect(await pressIn("OK")).toBe(true);
    expect(await gone()).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/${ids.work}"`)).toBe(true);
  }, 60_000);

  test("MK6 MK12 the Move sheet one size, its list scrolling whole and its title whole; My Atoms its top where it is all; no New folder when user may not create", async () => {
    await phone();
    try {
      await visit("ada", `/atoms/${ids.loose}`);
      await pressInspectorAction("Move to…");
      expect(await page!.until(`[...document.querySelectorAll("dialog[open] .row-title")].some(t => t.textContent.includes("Many folders"))`)).toBe(true);
      expect(await untilLaidOut(page!, "dialog[open] .sheet")).toBe(true);
      // My Atoms is all Ada has: its top, with no way above it.
      expect(await page!.evaluate<boolean>(`!document.querySelector("dialog[open] .move-up")`)).toBe(true);
      const height = () => page!.evaluate<number>(`Math.round(document.querySelector("dialog[open] .sheet").getBoundingClientRect().height)`);
      const first = await height();
      expect(await page!.evaluate<boolean>(`([...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent.includes("Many folders")).click(), true)`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("dialog[open] .row-title")].some(t => t.textContent.includes("Folder 30")) && document.querySelector("dialog[open] .sheet-note .sheet-line") !== null`)).toBe(true);
      expect(await height()).toBe(first);
      // The last folder is reached by scrolling, and the title is whole.
      const reached = await page!.evaluate<{ inside: boolean; title: boolean; held: boolean }>(`(() => {
        const last = [...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent.includes("Folder 30"));
        last.scrollIntoView({ block: "nearest" });
        const body = document.querySelector("dialog[open] .sheet-body").getBoundingClientRect();
        const row = last.getBoundingClientRect();
        const title = document.querySelector("dialog[open] .sheet-title");
        const sheet = document.querySelector("dialog[open] .sheet").getBoundingClientRect();
        const held = el => { const r = el.getBoundingClientRect(); return r.top >= sheet.top && r.bottom <= sheet.bottom && (r.bottom <= body.top + 1 || r.top >= body.bottom - 1); };
        const up = document.querySelector("dialog[open] .move-up"), note = document.querySelector("dialog[open] .sheet-note .sheet-line");
        return { inside: row.top >= body.top - 1 && row.bottom <= body.bottom + 1, title: title.clientHeight >= 20 && title.scrollHeight <= title.clientHeight + 1, held: held(up) && held(note) && note.getBoundingClientRect().top >= body.bottom - 1 };
      })()`);
      // The way up and the line about the action are held, outside what scrolls, the line above the actions.
      expect(reached).toEqual({ inside: true, title: true, held: true });
      expect(isolates(await page!.evaluate<string>(`document.querySelector("dialog[open] .move-up").getAttribute("aria-label")`))).toBe("Back to “My Atoms”");
      await page!.evaluate(`document.querySelector("dialog[open] .sheet-cancel").click()`);
      expect(await gone()).toBe(true);
      // One who may not make a folder there: no New folder button in top bar.
      await visit("bob", `/atoms/${ids.team}`);
      expect(await page!.until(`document.querySelector('.top-bar button[aria-label="More"]') !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
    } finally {
      await page!.evaluate(`document.querySelector("dialog[open] .sheet-cancel")?.click()`);
      await wide();
    }
  }, 60_000);

  test("MK6 a folder one may not add to: Move here not pressable, said why; a folder with no folders in it said so", async () => {
    await wide();
    try {
      await visit("dee", `/atoms/${ids.plans}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "Q3")`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "Q3").click()`);
      await pressInspectorAction("Move to…");
      expect(await page!.until(`[...document.querySelectorAll("dialog[open] .row-title")].some(t => t.textContent.includes("Locked"))`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll("dialog[open] .row")].find(r => r.textContent.includes("Locked")).click()`);
      expect(await page!.until(`document.querySelector("dialog[open] .move-heading")?.textContent.includes("Locked") && document.querySelector("dialog[open] .move-none")`)).toBe(true);
      expect(isolates(await page!.evaluate<string>(`document.querySelector("dialog[open] .move-none").textContent`))).toBe("No folders in “Locked”.");
      expect(await page!.until(`document.querySelector("dialog[open] .sheet-line")?.textContent.startsWith("You can't add to")`)).toBe(true);
      expect(isolates((await sheet())!.line!)).toBe("You can't add to “Locked”.");
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Move here").disabled`)).toBe(true);
    } finally {
      await page!.evaluate(`document.querySelector("dialog[open] .sheet-cancel")?.click()`);
    }
  }, 60_000);
});

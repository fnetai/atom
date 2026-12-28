// UX9 to UX11 (the-shell-for-people.md): Atoms opens at what is the person's own, a row says
// what a person reads, and a folder is a list; in a Chrome with no window, with a clock set by
// the test. In CI the browser must be there; elsewhere, without one, the test is skipped.

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { Id, JsonObject } from "../../contract/model";
import type { Asker } from "./asker";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize, shellReady, type Page } from "./testing/chrome";
import { keepPrefs } from "./yours/prefs";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX9: CI has no Chrome to check the shell with");
const log: Log = { info: () => {}, error: () => {} };

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
let rootId: Id;
const ids: Record<string, Id> = {};
/** The browser's "now": 10:00 on a day in June, in the machine's time zone. */
const NOW = new Date(2026, 5, 10, 10, 0, 0);

/** Who asks: a request of the test says so; a page by its `as` cookie, else the root in a session. */
const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const who = /(?:^|; )as=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
  if (who !== undefined && ids[who] !== undefined) return { user: ids[who]!, how: "session", session: `${who}-session` };
  return { user: rootId, how: "session", session: "a-session" };
};

/** A request as the root, by the API, so that what a request does on making a user is done (A48). */
async function made(parent: Id, doc: Record<string, unknown>): Promise<Id> {
  const answer = await fetch(`http://127.0.0.1:${atom!.port}/api/v1/atoms`, { method: "POST", headers: { host: `localhost:${atom!.port}`, "content-type": "application/json", "x-test-as": (await atom!.kernel.byUrn("user/root"))!.id }, body: JSON.stringify({ parent_id: parent, doc }) });
  expect(answer.status).toBe(201);
  return ((await answer.json()) as { id: Id }).id;
}

/** A role of these permissions, granted on `place` to `user`. */
async function grant(place: Id, user: Id, permissions: string[]): Promise<void> {
  const kernel = atom!.kernel;
  const role = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: `role-${user}-${place}`, type: "atom.role" } });
  for (const permission of permissions) await kernel.create({ parent_id: role.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
  const lists = (await kernel.byUrn("rbac"))!.id;
  const list = (await kernel.child(lists, place)) ?? (await kernel.create({ parent_id: lists, doc: { name: place, type: "atom.rbac" } }));
  await kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id: role.id } });
}

/** Makes `doc` under `parent` as if at `when`, the store's clock set to it. */
async function at(when: Date, parent: Id, doc: JsonObject & { name: string; type: string }): Promise<Id> {
  setSystemTime(when);
  try {
    return (await atom!.kernel.create({ parent_id: parent, doc })).id;
  } finally {
    setSystemTime();
  }
}

const day = (days: number, hour: number) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + days, hour, 0, 0);

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: tested });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;
  rootId = (await kernel.byUrn("user/root"))!.id;
  const users = (await kernel.byUrn("users"))!.id;
  // Users made by a request, each with its own directory (A48).
  ids.user = await made(users, { name: "user@atom.test", type: "atom.user" });
  ids.sharer = await made(users, { name: "sharer@atom.test", type: "atom.user" });
  ids.gone = await made(users, { name: "gone@atom.test", type: "atom.user" });
  ids.fresh = await made(users, { name: "fresh@atom.test", type: "atom.user" });
  // A user with no directory; and one who may list and get user.directories, and not users.
  ids.nodir = (await kernel.create({ parent_id: users, doc: { name: "nodir@atom.test", type: "atom.user" } })).id;
  ids.lister = (await kernel.create({ parent_id: users, doc: { name: "lister@atom.test", type: "atom.user" } })).id;
  await keepPrefs(kernel, rootId, { atoms_view: "columns" });
  await keepPrefs(kernel, ids.lister, { atoms_view: "columns" });
  const directories = (await kernel.byUrn("userdirs"))!.id;
  await grant(directories, ids.lister, ["atom.get", "atom.list", "system.get", "system.list"]);
  // gone's directory stays when gone is removed (A50); the lister is let get it.
  ids.goneDir = (await kernel.child(directories, ids.gone!))!.id;
  await kernel.remove(ids.gone);
  await grant(ids.goneDir, ids.lister, ["atom.get", "atom.list"]);
  // In user's own directory, which user.directories above it they may not get: a folder and a document in it.
  const usersOwn = (await kernel.child(directories, ids.user!))!.id;
  ids.trip = (await kernel.create({ parent_id: usersOwn, doc: { name: "trip", type: "atom.folder" } })).id;
  await kernel.create({ parent_id: ids.trip, doc: { name: "photo", type: "atom" } });
  // The registry, listed by the lister and not got (W7): no urn is answered.
  await grant((await kernel.byUrn("registry"))!.id, ids.lister, ["atom.list"]);
  // A root made by a person, shared with sharer.
  ids.family = (await kernel.create({ parent_id: null, doc: { name: "Family", type: "atom.folder" } })).id;
  await grant(ids.family, ids.sharer, ["atom.get", "atom.list"]);
  await grant(ids.family, rootId, ["atom.get", "atom.list"]);
  // In root's own directory: folders and documents changed at the times UX10 says, and the rest.
  const mine = (await kernel.byUrn("userdir/root"))!.id;
  ids.dated = (await kernel.create({ parent_id: mine, doc: { name: "dated", type: "atom.folder" } })).id;
  for (const [name, when] of [
    ["today", day(0, 8)],
    ["late yesterday", day(-1, 23)],
    ["early yesterday", day(-1, 4)],
    ["four days", day(-4, 12)],
    ["seven days", day(-7, 12)],
    ["last year", new Date(NOW.getFullYear() - 1, 2, 3, 12)],
    ["tomorrow", day(1, 12)],
  ] as const)
    ids[name] = await at(when, ids.dated, name === "four days" ? { name, type: "atom", items: ["süt", "ekmek"], meta: { a: 1, b: 2 } } : { name, type: "atom" });
  ids.inner = await at(day(0, 8), ids.dated, { name: "inner", type: "atom.folder" });
  ids.empty = (await kernel.create({ parent_id: mine, doc: { name: "empty", type: "atom.folder" } })).id;
  ids.letter = (await kernel.create({ parent_id: mine, doc: { name: "letter", type: "atom" } })).id;
  await kernel.create({ parent_id: ids.letter, doc: { name: "attachment", type: "atom" } });
  ids.planted = (await kernel.create({ parent_id: mine, doc: { name: ids.user, type: "atom.user.directory" } })).id;
  page = await openChrome(chrome);
  // The browser's time zone, the store's; and its clock, before any page runs.
  await page.send("Emulation.setTimezoneOverride", { timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone });
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => { const fixed = ${NOW.getTime()}; const Real = Date; class Fixed extends Real { constructor(...a) { if (a.length === 0) super(fixed); else super(...a); } static now() { return fixed; } } globalThis.Date = Fixed; })();`,
  });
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
const wide = () => size(1280, 800, false);
const phone = () => size(390, 844, true);
/** The rows' titles of the view's lists, in order. */
const rows = (within = ".main") => page!.evaluate<string[]>(`[...document.querySelectorAll("${within} .col-row-name, ${within} .phone-atom-name, ${within} .row-title")].map(t => t.textContent)`);
const visit = async (who: string, path: string) => {
  await page!.go(origin);
  await as(who);
  await page!.go(`${origin}${path}`);
};

describe.skipIf(chrome === null)("the person's own atoms (UX9 to UX11)", () => {
  test("UX9, FL2: System roots are hidden by default and revealed per-user via More / ⌘⇧. / You toggle, showing all five seed roots in order", async () => {
    await wide();
    await visit("root", "/atoms");
    // FL2, MK7: by default show_system_atoms is false, so root sees My Atoms + Family + Bin and NO System heading.
    expect(await page!.until(`[...document.querySelectorAll(".first-level .col-row-name")].map(t => t.textContent).join(",") === "My Atoms,Family,Bin"`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".first-level .section-heading")`)).toBe(true);
    // Toggle "Show system atoms" via Columns TopBar More button.
    expect(await page!.press("More")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll('[role="menu"] .atom-menu-label')].some(t => t.textContent === "Show system atoms")`)).toBe(true);
    expect(await page!.press("Show system atoms")).toBe(true);
    expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
    const roots = (await (await fetch(`http://127.0.0.1:${atom!.port}/api/v1/roots`, { headers: { host: `localhost:${atom!.port}`, "x-test-as": (await atom!.kernel.byUrn("user/root"))!.id } })).json()) as { atoms: { name: string; urn: string | null }[] };
    const seeded = ["userdirs", "system", "gateway", "registry", "triggers"];
    const system = roots.atoms.filter(root => root.urn !== null && seeded.includes(root.urn)).map(root => root.name);
    expect(system.sort()).toEqual(["gateway", "registry", "system", "triggers", "user.directories"]);
    const first = await rows(".column");
    expect(first.slice(0, 2)).toEqual(["My Atoms", "Family"]);
    expect(first.at(-1)).toBe("Bin");
    // FL4: duplicate standalone Vault row under System is removed; Vault lives once at system/vault.
    expect(first.slice(2, -1)).toEqual(roots.atoms.filter(root => root.urn !== null && seeded.includes(root.urn)).map(root => root.name));
    expect(first).not.toContain("Vault");
    // Three of the five are not marked system, and are under System all the same; all five have a folder's sign and a chevron.
    expect(await Promise.all(["gateway", "registry", "triggers"].map(async urn => (await atom!.kernel.byUrn(urn))!.system))).toEqual([false, false, false]);
    const signs = await page!.evaluate<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll(".column .col-row")].map(r => [r.querySelector(".col-row-name").textContent, (r.querySelector(".atom-kind-folder") ? "folder" : "document") + (r.querySelector(".chevron") ? ">" : "")]))`);
    for (const name of ["gateway", "registry", "system", "triggers", "user.directories"]) expect([name, signs[name]]).toEqual([name, "folder>"]);
    // A type whose name ends in .folder is a folder too: in system, types and rbac.
    await page!.go(`${origin}/atoms/${(await atom!.kernel.byUrn("system"))!.id}`);
    expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "rbac")`)).toBe(true);
    const inner = await page!.evaluate<Record<string, boolean>>(`Object.fromEntries([...document.querySelectorAll(".column.last .col-row")].map(r => [r.querySelector(".col-row-name").textContent, !!r.querySelector(".atom-kind-folder")]))`);
    expect([inner.types, inner.rbac]).toEqual([true, true]);
    // FL2: toggling OFF while inside a system atom navigates calmly to /atoms and announces.
    expect(await page!.press("More")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll('[role="menu"] .atom-menu-label')].some(t => t.textContent === "Hide system atoms")`)).toBe(true);
    expect(await page!.press("Hide system atoms")).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".first-level") !== null && !document.querySelector(".first-level .section-heading")`)).toBe(true);
    expect(await page!.until(`(document.querySelector("[role='status']")?.textContent ?? "").includes("System atoms hidden.")`)).toBe(true);
    // FL2, SC2: deep-linking to /atoms/<system id> still opens it directly while hidden, with a clear escape crumb.
    await page!.go(`${origin}/atoms/${(await atom!.kernel.byUrn("system"))!.id}`);
    expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "rbac")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".crumbs")?.textContent ?? ""`)).toContain("Atoms");
    // One who lists the registry and may not get it: it is in the personal/shared group, with its icon; System hidden until toggled on; Bin last.
    await visit("lister", "/atoms");
    expect(await page!.until(`[...document.querySelectorAll(".first-level .col-row-name")].map(t => t.textContent).join(",") === "registry,Bin"`)).toBe(true);
    expect(await page!.press("More")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll('[role="menu"] .atom-menu-label')].some(t => t.textContent === "Show system atoms")`)).toBe(true);
    expect(await page!.press("Show system atoms")).toBe(true);
    expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
    const groups = await page!.evaluate<string[][]>(`[[...document.querySelectorAll(".first-level > div:first-child .col-row-name")].map(t => t.textContent), [...document.querySelectorAll(".first-level .section .col-row-name")].map(t => t.textContent)]`);
    expect(groups).toEqual([["registry"], ["user.directories"]]);
    expect(await page!.evaluate<boolean>(`(() => { const r = [...document.querySelectorAll(".col-row")].find(r => r.querySelector(".col-row-name").textContent === "registry"); return !!r.querySelector(".atom-kind-icon"); })()`)).toBe(true);
  }, 45_000);

  test("UX9 My Atoms alone is /atoms itself: titled so, no way back, its address written as /atoms; one with a shared root sees both and no System; one with nothing is told so", async () => {
    await phone();
    try {
      await visit("user", "/atoms");
      expect(await page!.until(`document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "My Atoms"`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".top-bar .back")`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".phone-atom-name")].some(t => t.textContent === "trip")`)).toBe(true);
      // Its own address is /atoms, in the same step of the history, gone to and from a link.
      const directory = (await atom!.kernel.child((await atom!.kernel.byUrn("userdirs"))!.id, ids.user!))!.id;
      const length = await page!.evaluate<number>("history.length");
      await page!.evaluate(`history.pushState(null, "", "/atoms/${directory}"); dispatchEvent(new PopStateEvent("popstate"))`);
      expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "My Atoms"`)).toBe(true);
      expect(await page!.evaluate<number>("history.length")).toBe(length + 1);
      await page!.go(`${origin}/atoms/${directory}`);
      expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "My Atoms"`)).toBe(true);
      // A root shared with the person: the first level, My Atoms and the root (plus Bin last), and no System.
      await visit("sharer", "/atoms");
      expect(await page!.until(`document.querySelectorAll(".phone-atom-name").length === 3`)).toBe(true);
      expect(await rows()).toEqual(["My Atoms", "Family", "Bin"]);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".section-heading")`)).toBe(true);
      // An atom in one's own directory, opened from a link: drawn from My Atoms, nothing above it asked.
      await visit("user", `/atoms/${ids.trip}`);
      expect(await page!.until(`document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "trip" && [...document.querySelectorAll(".phone-atom-name")].some(t => t.textContent === "photo")`)).toBe(true);
      // Its way back is called My Atoms, and goes to /atoms.
      expect(await page!.press("Back to My Atoms")).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "My Atoms"`)).toBe(true);
      // My Atoms empty, for one new to Atom: its own words.
      await visit("fresh", "/atoms");
      expect(await page!.until(`document.querySelector(".empty-view .empty-title")?.textContent === "My Atoms is empty" && document.querySelector(".empty-view .empty-sentence")?.textContent === "What you and your apps keep in avioos will be here."`)).toBe(true);
      // No directory, nothing to list.
      await visit("nodir", "/atoms");
      expect(await page!.until(`document.querySelector(".empty-view .empty-title")?.textContent === "No atoms yet" && document.querySelector(".empty-view .empty-sentence")?.textContent === "Atoms you keep will be here."`)).toBe(true);
    } finally {
      await wide();
    }
  }, 30_000);

  test("UX9 the way into one's own directory starts at My Atoms; another's is called by its user's name, a removed one's Removed user or Someone else; one elsewhere is Untitled folder; no user's id is shown", async () => {
    await wide();
    await visit("root", `/atoms/${ids.dated}`);
    expect(await page!.until(`document.querySelector(".crumbs")?.textContent === "Atoms › My Atoms › dated"`)).toBe(true);
    expect(await page!.evaluate<string>("document.title")).toBe("dated – avioos");
    await page!.go(`${origin}/atoms/${(await atom!.kernel.byUrn("userdir/root"))!.id}`);
    expect(await page!.until(`document.title === "My Atoms – avioos"`)).toBe(true);
    // An atom.user.directory made in one's own folder is no one's.
    expect(await page!.until(`[...document.querySelectorAll(".col-row-name")].some(t => t.textContent === "Untitled folder")`)).toBe(true);
    // One's own directory chosen under System's user.directories is My Atoms, its way starting at it.
    await page!.go(`${origin}/atoms/${(await atom!.kernel.byUrn("userdirs"))!.id}`);
    expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "My Atoms")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "My Atoms").click()`);
    expect(await page!.until(`document.querySelector(".crumbs")?.textContent === "Atoms › My Atoms"`)).toBe(true);
    // Under System, user.directories: by their users' names; a removed user's, Removed user, to who may get users.
    await page!.go(`${origin}/atoms/${(await atom!.kernel.byUrn("userdirs"))!.id}`);
    expect(await page!.until(`[...document.querySelectorAll(".column .col-row-name")].some(t => t.textContent === "user@atom.test") && [...document.querySelectorAll(".column .col-row-name")].some(t => t.textContent === "Removed user")`)).toBe(true);
    const ids_ = Object.values(ids);
    const shown = await page!.evaluate<string>(`document.querySelector(".main").innerText`);
    expect(ids_.filter(id => shown.includes(id))).toEqual([]);
    // To one who may not get users: Someone else.
    await visit("lister", `/atoms/${(await atom!.kernel.byUrn("userdirs"))!.id}`);
    expect(await page!.until(`[...document.querySelectorAll(".col-row-name")].some(t => t.textContent === "Someone else")`)).toBe(true);
  }, 30_000);

  test("UX10 rows say kind and when changed as people say it (folders too); one height; the inspector's Kind, full time, and More disclosure", async () => {
    await phone();
    try {
      await visit("root", `/atoms/${ids.dated}`);
      expect(await page!.until(`[...document.querySelectorAll(".phone-atom-name")].some(t => t.textContent === "tomorrow")`)).toBe(true);
      const said = await page!.evaluate<Record<string, string | null>>(`Object.fromEntries([...document.querySelectorAll(".phone-atom-row")].map(r => [r.querySelector(".phone-atom-name").textContent, (r.querySelector(".phone-atom-detail")?.textContent ?? "").replace(/, [^,]+$/, "").trim() || null]))`);
      const expected = await page!.evaluate<Record<string, string>>(`(() => {
        const region = new Intl.Locale(navigator.language).maximize().region;
        const at = region ? "en-" + region : "en";
        const fmt = (date, opts) => new Intl.DateTimeFormat(at, opts).format(date);
        const cap = t => t.charAt(0).toLocaleUpperCase() + t.slice(1);
        const d = (y, m, dd, h) => new Date(y, m, dd, h);
        const n = new Date();
        const yesterday = cap(new Intl.RelativeTimeFormat(at, { numeric: "auto" }).format(-1, "day"));
        return {
          "today": fmt(d(n.getFullYear(), n.getMonth(), n.getDate(), 8), { timeStyle: "short" }),
          "late yesterday": yesterday,
          "early yesterday": yesterday,
          "four days": fmt(d(n.getFullYear(), n.getMonth(), n.getDate() - 4, 12), { weekday: "long" }),
          "seven days": fmt(d(n.getFullYear(), n.getMonth(), n.getDate() - 7, 12), { day: "numeric", month: "long" }),
          "last year": fmt(d(n.getFullYear() - 1, 2, 3, 12), { day: "numeric", month: "long", year: "numeric" }),
          "tomorrow": fmt(d(n.getFullYear(), n.getMonth(), n.getDate() + 1, 12), { day: "numeric", month: "short", year: "numeric" }),
          // UX14: the inspector says it in full, with its time.
          "four days in full": fmt(d(n.getFullYear(), n.getMonth(), n.getDate() - 4, 12), { weekday: "long" }) + " at " + fmt(d(n.getFullYear(), n.getMonth(), n.getDate() - 4, 12), { timeStyle: "short" }),
        };
      })()`);
      for (const [name, words] of Object.entries(expected)) if (!name.endsWith(" in full")) expect([name, said[name]]).toEqual([name, words]);
      // Readable folders also show their Changed time, plus a chevron and folder icon; one uniform row height.
      const kinds = await page!.evaluate<{ name: string; chevron: boolean; height: number; isFolder: boolean }[]>(`[...document.querySelectorAll(".phone-atom-row")].map(r => ({ name: r.querySelector(".phone-atom-name").textContent, chevron: !!r.querySelector(".chevron"), height: Math.round(r.getBoundingClientRect().height), isFolder: !!r.querySelector(".atom-kind-folder") }))`);
      const inner = kinds.find(row => row.name === "inner")!;
      const today = kinds.find(row => row.name === "today")!;
      expect([said.inner, inner.chevron, today.chevron, inner.isFolder, today.isFolder]).toEqual([expected.today, false, false, true, false]);
      expect(new Set(kinds.map(row => row.height)).size).toBe(1);

      // FL1, UX10: in Columns Inspector, Content holds user fields; Info holds Kind, Path, Changed (in full, UX14), and Type sits under the closed More disclosure.
      await wide();
      await visit("root", `/atoms/${ids.dated}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "four days")`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "four days").click()`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "four days" && document.querySelectorAll(".inspector .fields.content .field-row").length === 2`)).toBe(true);
      expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".inspector .section-heading")].map(h => h.textContent)`)).toEqual(["Content", "Info"]);
      const contentFields = await page!.evaluate<string[][]>(`[...document.querySelectorAll(".inspector .fields.content .field-row")].map(f => [f.querySelector("dt").textContent, f.querySelector("dd").textContent])`);
      expect(contentFields).toEqual([
        ["Items", "süt, ekmek"],
        ["Meta", "2 fields"],
      ]);
      const infoBeforeMore = Object.fromEntries(
        await page!.evaluate<string[][]>(`[...document.querySelectorAll(".inspector .fields.info .field-row")].map(f => [f.querySelector("dt").textContent, f.querySelector("dd").textContent])`),
      );
      expect(infoBeforeMore.Kind).toBe("Document");
      expect(infoBeforeMore.Changed).toBe(`${expected["four days in full"]!}, by avioos`);
      expect(infoBeforeMore.Type).toBeUndefined();
      await page!.evaluate(`document.querySelector(".inspector .inspector-more-part button").click()`);
      expect(await page!.until(`[...document.querySelectorAll(".inspector .fields.info-more dt")].some(dt => dt.textContent === "Type")`)).toBe(true);
      const infoAfterMore = Object.fromEntries(
        await page!.evaluate<string[][]>(`[...document.querySelectorAll(".inspector .fields.info-more .field-row")].map(f => [f.querySelector("dt").textContent, f.querySelector("dd").textContent])`),
      );
      expect(infoAfterMore.Type).toBe("atom");
      expect(await page!.evaluate<boolean>(`!document.querySelector(".inspector .chip")`)).toBe(true);
      // A folder's inspector: Folder in Info, AND Changed time shown (since readable folders show when changed).
      await page!.go(`${origin}/atoms/${ids.inner}`);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "inner"`)).toBe(true);
      expect(await page!.evaluate<string[]>(`(() => { const f = document.querySelector(".inspector .fields.info .field-row"); return [f.querySelector("dt").textContent, f.querySelector("dd").textContent]; })()`)).toEqual(["Kind", "Folder"]);
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".inspector dt")].some(t => t.textContent === "Changed")`)).toBe(true);
    } finally {
      await wide();
    }
  }, 30_000);

  test("UX11 a folder is a list, empty or not; in columns a chosen document shows its inspector with no extra column; on a phone a folder's About is a step", async () => {
    await wide();
    await visit("root", `/atoms/${ids.empty}`);
    // An empty folder: a column of its own, saying so.
    expect(await page!.until(`document.querySelector(".column.last .empty")?.textContent === "This folder is empty."`)).toBe(true);
    // A document chosen in its folder column: its inspector, and no extra column of its own.
    await page!.go(`${origin}/atoms/${ids.dated}`);
    expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "today")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".column.last .col-row")].find(r => r.querySelector(".col-row-name").textContent === "today").click()`);
    expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "today"`)).toBe(true);
    expect(await page!.until(`document.querySelectorAll(".column").length === 3 && !document.querySelector(".column .waiting")`)).toBe(true);
    await phone();
    try {
      await page!.go(`${origin}/atoms/${ids.empty}`);
      expect(await page!.until(`document.querySelector(".atoms-phone-list .empty-view .empty-title")?.textContent === "This folder is empty" && !document.querySelector(".atoms-phone-list .empty-view .empty-sentence")`)).toBe(true);
      // MK3: a folder's About is in its More options sheet (UX11).
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("dialog.atom-phone-sheet .atom-menu-label")].some(t => t.textContent.trim() === "Info")`)).toBe(true);
      expect(await page!.press("Info")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "empty"`)).toBe(true);
      await page!.evaluate("history.back()");
      expect(await page!.until(`!document.querySelector(".inspector") && document.querySelector(".atoms-phone-list .empty-view")`)).toBe(true);
    } finally {
      await wide();
    }
  }, 30_000);

  test("H14 H15 LV6 a folder with more than 100 atoms pages through all of them in columns and on phone, and keeps loaded pages on live updates", async () => {
    const k = atom!.kernel;
    const rootDir = (await k.child((await k.byUrn("userdirs"))!.id, (await k.byUrn("user/root"))!.id))!.id;
    const big = await k.create({ parent_id: rootDir, doc: { name: "many-notes", type: "atom.folder" } });
    for (let i = 0; i < 250; i++) {
      await k.create({ parent_id: big.id, doc: { name: `Note ${String(i).padStart(3, "0")}`, type: "atom" } });
    }
    try {
      await wide();
      await visit("root", `/atoms/${big.id}`);
      // Page 1: virtualized rows start at Note 000 and Load more footer is present.
      expect(await page!.until(`document.querySelectorAll(".column.last .col-row").length >= 15 && document.querySelector(".column.last .atoms-more button") !== null`)).toBe(true);
      expect(await page!.evaluate<string>(`document.querySelector(".column.last .col-row-name").textContent`)).toBe("Note 000");

      // Load page 2 via Load more button -> total grows past 100 (scrolling to bottom reaches Note 199).
      await page!.evaluate(`(() => { const b = document.querySelector(".column.last .atoms-more button"); b.focus(); b.click(); })()`);
      expect(await page!.until(`document.querySelector(".column.last .vlist-inline").getBoundingClientRect().height > 5500`)).toBe(true);

      // Offline error on Load more keeps loaded rows intact and shows a failure banner.
      await page!.send("Network.enable");
      await page!.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      try {
        await page!.evaluate(`(() => { const b = document.querySelector(".column.last .atoms-more button"); b.focus(); b.click(); })()`);
        expect(await page!.until(`document.querySelector(".column.last .atoms-more .banner.failure") !== null`)).toBe(true);
      } finally {
        await page!.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      }

      // Load page 3 (final page) -> 250 rows, Load more unmounts, scrolling to bottom shows Note 249.
      await page!.evaluate(`(() => { const b = document.querySelector(".column.last .atoms-more button"); b.focus(); b.click(); })()`);
      expect(await page!.until(`document.querySelector(".column.last .atoms-more") === null`)).toBe(true);
      await page!.evaluate(`(() => { const c = document.querySelector(".column.last"); c.scrollTop = c.scrollHeight; })()`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "Note 249")`)).toBe(true);

      // LV6: live addition updates quietly in place across all loaded pages without truncating back to 100.
      await k.create({ parent_id: big.id, doc: { name: "Note 250", type: "atom" } });
      await page!.evaluate(`(() => { const c = document.querySelector(".column.last"); c.scrollTop = c.scrollHeight; })()`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "Note 250")`)).toBe(true);

      // Phone list also pages through children cleanly.
      await phone();
      try {
        await page!.go(`${origin}/atoms/${big.id}`);
        expect(await page!.until(`document.querySelectorAll(".atoms-phone-list .phone-atom-row").length >= 10 && document.querySelector(".atoms-phone-list .atoms-more button") !== null`)).toBe(true);
        expect(await page!.press("Load more")).toBe(true);
        expect(await page!.until(`document.querySelector(".atoms-phone-list .phone-vlist").getBoundingClientRect().height > 12000`)).toBe(true);
      } finally {
        await wide();
      }
    } finally {
      await k.remove(big.id);
    }
  }, 45_000);

  test("FL2: ⌘⇧. toggles System on macOS (US QWERTY '>' + Period), ignored on Linux and inside inputs/sheets/⌘K; Stack More persists per user (not duplicated in You/Settings)", async () => {
    const ua = await page!.evaluate<string>("navigator.userAgent");
    try {
      await wide();
      await visit("root", "/atoms");
      expect(await page!.until(`document.querySelector(".first-level") !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".first-level .section-heading")`)).toBe(true);

      // 1. Linux UA: ⌘⇧. does nothing.
      await page!.send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36", platform: "Linux x86_64" });
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      await nextFrames(page!);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".first-level .section-heading")`)).toBe(true);

      // 2. macOS UA: ⌘⇧. (US QWERTY key=">" code="Period") toggles System ON and announces; Ctrl+⌘⇧., Alt+⌘⇧., Sheet, and ⌘K are ignored.
      await page!.send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36", platform: "MacIntel" });
      // Ctrl+⌘⇧. and Alt+⌘⇧. must be ignored.
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ".", code: "Period", metaKey: true, shiftKey: true, ctrlKey: true, bubbles: true }))`);
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ".", code: "Period", metaKey: true, shiftKey: true, altKey: true, bubbles: true }))`);
      await nextFrames(page!);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".first-level .section-heading")`)).toBe(true);

      // While a Sheet (dialog[open]) is open, ⌘⇧. is ignored.
      expect(await page!.press("My Atoms")).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] button')].find(b => b.textContent?.trim() === "New folder")`)).toBe(true);
      expect(await page!.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      await nextFrames(page!);
      expect(await page!.press("Cancel")).toBe(true);
      expect(await page!.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!document.querySelector(".first-level .section-heading")`)).toBe(true);

      // Real ⌘⇧. toggles ON.
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
      expect(await page!.until(`(document.querySelector("[role='status']")?.textContent ?? "").includes("System atoms shown.")`)).toBe(true);

      // While ⌘K is open (or inside an input), ⌘⇧. is ignored.
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }))`);
      expect(await page!.until(`document.querySelector(".find-box input") !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector(".find-box input").dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      await nextFrames(page!);
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      expect(await page!.until(`document.querySelector(".find-box") === null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);

      // Part 6a: Show system atoms lives in Atoms's own menu + ⌘⇧. only (no duplicate switch in You or Settings).
      await page!.go(`${origin}/you`);
      expect(await page!.until(`document.querySelector('.ld-split[data-ld-place="you"]') !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector("#you-show-system-atoms") === null`)).toBe(true);
      await page!.go(`${origin}/settings`);
      expect(await page!.until(`document.querySelector('.ld-split[data-ld-place="settings"]') !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector("#you-show-system-atoms") === null`)).toBe(true);

      // Toggle OFF via Atoms More sheet.
      await page!.go(`${origin}/atoms`);
      expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
      expect(await page!.press("More")).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll('[role="menu"] .atom-menu-label')].some(t => t.textContent === "Hide system atoms")`)).toBe(true);
      expect(await page!.press("Hide system atoms")).toBe(true);
      expect(await page!.until(`!document.querySelector(".first-level .section-heading")`)).toBe(true);

      // Offline/failed PUT /api/v1/me/prefs in Atoms surfaces a failure banner (not silent) and recovers cleanly once unblocked.
      await page!.send("Network.enable");
      await page!.send("Network.setBlockedURLs", { urls: ["*/api/v1/me/prefs"] });
      try {
        await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
        expect(await page!.until(`document.querySelector(".banner.failure") !== null`)).toBe(true);
      } finally {
        await page!.send("Network.setBlockedURLs", { urls: [] });
      }
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System" && document.querySelector(".banner.failure") === null`)).toBe(true);
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      expect(await page!.until(`!document.querySelector(".first-level .section-heading")`)).toBe(true);

      // Phone list: More button on /atoms first level AND inside My Atoms toggles System cleanly.
      await phone();
      await page!.go(`${origin}/atoms`);
      expect(await page!.until(`document.querySelector('.top-bar button[aria-label="More"]') !== null && !document.querySelector(".first-level .section-heading")`)).toBe(true);
      expect(await page!.press("More")).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("dialog.atom-phone-sheet .atom-menu-label")].some(t => t.textContent === "Show system atoms")`)).toBe(true);
      expect(await page!.press("Show system atoms")).toBe(true);
      expect(await page!.until(`document.querySelector(".first-level .section-heading")?.textContent === "System"`)).toBe(true);
      // Enter My Atoms -> More sheet includes Hide system atoms -> click hides System again.
      expect(await page!.press("My Atoms")).toBe(true);
      expect(await page!.until(`document.querySelector('.top-bar button[aria-label="More"]') !== null`)).toBe(true);
      expect(await page!.press("More")).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll("dialog.atom-phone-sheet .atom-menu-label")].some(t => t.textContent === "Hide system atoms")`)).toBe(true);
      expect(await page!.press("Hide system atoms")).toBe(true);
      await nextFrames(page!);
      // Deep link to system while hidden on Phone provides a clear way back.
      const sysId = (await atom!.kernel.byUrn("system"))!.id;
      await page!.go(`${origin}/atoms/${sysId}`);
      expect(await page!.until(`document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "system" && document.querySelector(".top-bar .back") !== null`)).toBe(true);
      // Toggling System OFF while inspecting a system atom clears stale overlay history.state and focuses the view title (no focus drop to body).
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      expect(await page!.until(`document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "system"`)).toBe(true);
      await page!.evaluate(`history.replaceState({ ...(history.state || {}), about: true }, "", location.pathname)`);
      await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
      expect(await page!.until(`location.pathname === "/atoms" && document.activeElement?.matches(".top-bar-title")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`history.state?.about === undefined`)).toBe(true);

      // FL2 with mineOnly === true (temporarily move Family under root's own directory so My Atoms is root's only visible root):
      // deep-link to system keeps "Atoms › system" crumb (never "My Atoms › system"), Phone Back says "Back to My Atoms",
      // and toggling System OFF inside My Atoms symmetrically normalizes /atoms/<dirId> back to /atoms.
      const rootDir = (await atom!.kernel.byUrn("userdir/root"))!.id;
      await atom!.kernel.move(ids.family!, rootDir);
      try {
        await wide();
        await page!.go(`${origin}/atoms/${sysId}`);
        expect(await page!.until(`document.querySelector(".crumbs")?.textContent === "Atoms › system"`)).toBe(true);
        await phone();
        await page!.go(`${origin}/atoms/${sysId}`);
        expect(await page!.until(`document.querySelector(".top-bar .back")?.getAttribute("aria-label") === "Back to My Atoms"`)).toBe(true);
        // Show System ON -> URL inside My Atoms is /atoms/<rootDir> -> toggle OFF -> URL normalizes back to /atoms.
        await page!.go(`${origin}/atoms`);
        expect(await page!.until(`location.pathname === "/atoms" && document.querySelector(".main .top-bar .top-bar-title")?.textContent?.trim() === "My Atoms"`)).toBe(true);
        await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
        expect(await page!.until(`location.pathname === "/atoms/${rootDir}"`)).toBe(true);
        await page!.evaluate(`dispatchEvent(new KeyboardEvent("keydown", { key: ">", code: "Period", metaKey: true, shiftKey: true, bubbles: true }))`);
        expect(await page!.until(`location.pathname === "/atoms"`)).toBe(true);
      } finally {
        await atom!.kernel.move(ids.family!, null);
      }
    } finally {
      await page!.send("Emulation.setUserAgentOverride", { userAgent: ua });
      await wide();
    }
  }, 45_000);

  test("FL4: protected folders under system render locked (never empty), open their apps with locked rows & roving arrows, hide non-app empty columns, and show 'Protected by avioos' on 404", async () => {
    await wide();
    const k = atom!.kernel;
    const rootId = (await k.byUrn("user/root"))!.id;
    const sysId = (await k.byUrn("system"))!.id;
    const vaultId = (await k.byUrn("vault"))!.id;
    const agentsId = (await k.byUrn("agents"))!.id;
    const heldId = (await k.byUrn("held"))!.id;

    // Seed two agents and an active held call for root so we verify populated locked rows, roving arrows, and routing.
    const futureUntil = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();
    const seeded: Id[] = [];
    let agentId!: Id;
    let heldCallId!: Id;
    await k.transaction(async tx => {
      const aFolder = await tx.create({ parent_id: agentsId, doc: { name: rootId, type: "agent.owner" } });
      seeded.push(aFolder.id);
      const a1 = await tx.create({
        parent_id: aFolder.id,
        doc: { name: "temp1", type: "atom.agent", label: "Protected Test Agent", description: "", permissions: ["atom.get"], atoms: null, holds: [], until: futureUntil, made: nowIso, stopped: null },
      });
      await tx.update(a1.id, { doc: { ...a1.doc, name: a1.id } });
      agentId = a1.id;
      const a2 = await tx.create({
        parent_id: aFolder.id,
        doc: { name: "temp2", type: "atom.agent", label: "Second Protected Agent", description: "", permissions: ["atom.get"], atoms: null, holds: [], until: futureUntil, made: nowIso, stopped: null },
      });
      await tx.update(a2.id, { doc: { ...a2.doc, name: a2.id } });
      const hFolder = await tx.create({ parent_id: heldId, doc: { name: rootId, type: "held.owner" } });
      seeded.push(hFolder.id);
      const h1 = await tx.create({
        parent_id: hFolder.id,
        doc: {
          name: "h-fl4-1",
          type: "atom.held_call",
          agent: agentId,
          owner: rootId,
          door: "api",
          action: "delete",
          args_b64: Buffer.from(JSON.stringify({ id: ids.empty! }), "utf8").toString("base64"),
          snapshot: { atom_id: ids.empty! },
          scope: { token: "t1", permissions: ["atom.delete"], atoms: null },
          reason: "SECRET_REASON_MUST_NOT_APPEAR",
          held_at: nowIso,
          until: futureUntil,
          state: "waiting",
        },
      });
      await tx.update(h1.id, { doc: { ...h1.doc, name: h1.id } });
      heldCallId = h1.id;
    });

    // Also grant `lister` read on `system` (via role/owner on system's grant list; lister is NOT in group/administrators)
    // to test FL4(d) 404 -> "Protected by avioos" with zero "Open in Vault" button!
    const listerGrants: Id[] = [];
    try {
      const rbac = (await k.byUrn("rbac"))!.id;
      const sysList = (await k.child(rbac, sysId))!;
      const ownerRole = (await k.byUrn("role/owner"))!.id;
      const grant = await k.create({ parent_id: sysList.id, doc: { name: ids.lister!, type: "atom.rbac.user", role_id: ownerRole } });
      listerGrants.push(grant.id);

      // 1. As root in Columns: all 11 secret folders under `system` render with lock icon and screen-reader "Protected" (no duplicate visible tag).
      await visit("root", `/atoms/${sysId}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "vault")`)).toBe(true);
      const sysDetails = await page!.evaluate<Record<string, { hidden: string | null; tag: string | null }>>(
        `Object.fromEntries([...document.querySelectorAll(".column.last .col-row")].map(r => [r.querySelector(".col-row-name").textContent, { hidden: r.querySelector(".visually-hidden")?.textContent ?? null, tag: r.querySelector(".col-row-tag")?.textContent ?? null }]))`,
      );
      for (const secretName of ["sign-in", "sessions", "tokens", "idps", "uploads", "archives", "firings", "runs", "vault", "agents", "held"]) {
        expect([secretName, sysDetails[secretName]]).toEqual([secretName, { hidden: "Protected", tag: null }]);
      }

      // 2. Non-app secret folder (`sign-in`): clicking renders NO empty column in Columns, shows "Protected by avioos" in Inspector (never "This folder is empty").
      const colsBefore = await page!.evaluate<number>(`document.querySelectorAll(".columns > .column").length`);
      expect(await page!.press("sign-in")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "sign-in" && document.querySelector(".inspector .protected-note")?.textContent?.includes("Protected by avioos")`)).toBe(true);
      expect(await page!.evaluate<number>(`document.querySelectorAll(".columns > .column").length`)).toBe(colsBefore);
      expect(await page!.evaluate<boolean>(`document.body.textContent.includes("This folder is empty")`)).toBe(false);

      // 3. Empty app-backed protected folder (`vault`): shows calm top-aligned locked state in Columns (no 50vh EmptyView) + "Open in Vault" in TopBar & Inspector (never "This folder is empty").
      expect(await page!.press("vault")).toBe(true);
      expect(await page!.until(`document.querySelector('[data-pane="column:${vaultId}"] .protected-empty')?.textContent?.includes("Protected — nothing in Vault yet")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector('[data-pane="column:${vaultId}"] .empty-view') === null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.body.textContent.includes("This folder is empty")`)).toBe(false);
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".top-bar button, .inspector button")].some(b => b.textContent?.trim() === "Open in Vault")`)).toBe(true);

      // 3b. Protected listing "Load more" pagination (> 50 vault secrets): loads 50 first, "Load more" fetches remaining 2.
      const vaultSecrets: Id[] = [];
      await k.transaction(async tx => {
        for (let i = 0; i < 52; i++) {
          const s = await tx.create({ parent_id: vaultId, doc: { name: `sec_${String(i).padStart(2, "0")}`, type: "vault.secret", current: 1 } });
          vaultSecrets.push(s.id);
        }
      });
      try {
        await visit("root", `/atoms/${sysId}`);
        expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "vault")`)).toBe(true);
        expect(await page!.press("vault")).toBe(true);
        expect(await page!.until(`document.querySelectorAll('[data-pane="column:${vaultId}"] .row').length === 50 && document.querySelector('[data-pane="column:${vaultId}"] .atoms-more button')?.textContent?.trim() === "Load more"`)).toBe(true);
        expect(await page!.press("Load more")).toBe(true);
        expect(await page!.until(`document.querySelectorAll('[data-pane="column:${vaultId}"] .row').length === 52 && document.querySelector('[data-pane="column:${vaultId}"] .atoms-more') === null`)).toBe(true);
      } finally {
        await k.transaction(async tx => {
          for (const id of vaultSecrets) await tx.remove(id);
        });
      }

      // 4. Populated `agents`: shows locked rows with doc.label, roving arrow keys (ArrowDown/ArrowUp, ArrowRight stays in Atoms, ArrowLeft returns to system), keeps "Open in Agents" visible, and clicking opens `/activity/agents/<id>`!
      expect(await page!.press("agents")).toBe(true);
      expect(await page!.until(`document.querySelectorAll('[data-pane="column:${agentsId}"] .row').length === 2`)).toBe(true);
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".top-bar button, .inspector button")].some(b => b.textContent?.trim() === "Open in Agents")`)).toBe(true);
      const sendKey = (kName: string) =>
        page!.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(kName)}, bubbles: true, cancelable: true }))`);
      await page!.evaluate(`document.querySelector('[data-pane="column:${agentsId}"] .row').focus()`);
      const firstRowText = await page!.evaluate<string>(`document.activeElement.querySelector(".row-title").textContent`);
      await sendKey("ArrowDown");
      const secondRowText = await page!.evaluate<string>(`document.activeElement.querySelector(".row-title").textContent`);
      expect(secondRowText).not.toBe(firstRowText);
      await sendKey("ArrowUp");
      await expectFocus(page!, `document.activeElement?.querySelector(".row-title")?.textContent === ${JSON.stringify(firstRowText)}`);
      // ArrowRight on a locked item stays inside Atoms (never navigates away to /activity/agents/...).
      await sendKey("ArrowRight");
      await nextFrames(page!, 2);
      expect(await page!.evaluate<string>(`location.pathname`)).toBe(`/atoms/${agentsId}`);
      // ArrowLeft returns focus to the `agents` row in the `system` column.
      await sendKey("ArrowLeft");
      await expectFocus(page!, `document.activeElement?.closest('[data-pane]')?.dataset.pane === ${JSON.stringify(`column:${sysId}`)} && document.activeElement?.querySelector(".col-row-name")?.textContent === "agents"`);
      expect(await page!.press("Protected Test Agent")).toBe(true);
      expect(await page!.until(`location.pathname === "/activity/agents/${agentId}"`)).toBe(true);

      // 5. Populated `held`: shows safe summary ("Delete atom", never SECRET_REASON), keeps "Open in Waiting" visible, and clicking opens `/waiting/<id>`!
      await page!.go(`${origin}/atoms/${sysId}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "held")`)).toBe(true);
      expect(await page!.press("held")).toBe(true);
      expect(await page!.until(`document.querySelector('[data-pane="column:${heldId}"]')?.textContent?.includes("Delete atom")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.body.textContent.includes("SECRET_REASON")`)).toBe(false);
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".top-bar button, .inspector button")].some(b => b.textContent?.trim() === "Open in Waiting")`)).toBe(true);
      expect(await page!.press("Delete atom")).toBe(true);
      expect(await page!.until(`location.pathname === "/waiting/${heldCallId}"`)).toBe(true);

      // 6. Phone list: non-app `sign-in` opens locked Inspector directly; populated `agents` shows `.protected-head` "Open in Agents" + locked row.
      await phone();
      await page!.go(`${origin}/atoms/${sysId}`);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "sign-in")`)).toBe(true);
      expect(await page!.press("sign-in")).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector .protected-note")?.textContent?.includes("Protected by avioos")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.body.textContent.includes("This folder is empty")`)).toBe(false);
      await page!.go(`${origin}/atoms/${sysId}`);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(t => t.textContent === "agents")`)).toBe(true);
      expect(await page!.press("agents")).toBe(true);
      expect(await page!.until(`document.querySelector(".protected-head")?.textContent?.includes("Open in Agents") && document.body.textContent.includes("Protected Test Agent")`)).toBe(true);

      // 7. Non-admin (`lister`) opening `system/vault` receives 404 -> calm "Protected by avioos" with ZERO "Open in Vault" button!
      await wide();
      await visit("lister", `/atoms/${sysId}`);
      expect(await page!.until(`[...document.querySelectorAll(".column.last .col-row-name")].some(t => t.textContent === "vault")`)).toBe(true);
      expect(await page!.press("vault")).toBe(true);
      expect(await page!.until(`document.querySelector('[data-pane="column:${vaultId}"]')?.textContent?.includes("Protected by avioos")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Open in Vault")`)).toBe(false);
    } finally {
      await wide();
      for (const g of listerGrants) await k.remove(g);
      for (const id of seeded.reverse()) {
        try {
          await k.remove(id);
        } catch {}
      }
    }
  }, 45_000);
});

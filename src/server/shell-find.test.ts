// SC6, SC7 (the-shell-screens.md): ⌘K / Ctrl+K opens one dialog over any view (and via the
// search button on the side, on a phone's top bar, and on an app's band), finds places and apps
// at once and atoms via POST /api/v1/search after 120 ms (one search in flight, previous
// aborted), shows My Atoms and user names (never ids or raw types), opens on Enter or click,
// restores focus on Esc/Cancel/scrim click, and keeps nothing anywhere.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { askerOf } from "./signin/who";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, goOffline, goOnline, holdTimers, nextFrames, openChrome, pressFindKey, requireChromeInCi, resize, type Page } from "./testing/chrome";
import { SAID } from "../shell/words";

const chrome = chromeOf();
requireChromeInCi(chrome, "SC6: CI has no Chrome to check ⌘K with");
const log: Log = { info: () => {}, error: () => {} };
const ENTRY = "dist/app/esm/index.js";
const MODULE = "export function createApp({ container }) { return { run(props) { container.textContent = props.atom.id; return { dispose() {} }; } }; }\n";

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
const ids: Record<string, Id> = {};

const tested = async (req: Request): Promise<Asker> => {
  if (req.headers.get("authorization") !== null) return askerOf(atom!.gate, req);
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  const cookie = req.headers.get("cookie") ?? "";
  if (cookie.includes("as=guest")) return { user: (await atom!.kernel.byUrn("user/guest"))!.id, how: "guest" };
  if (cookie.includes("as=homeless")) return { user: ids.homeless!, how: "session", session: "h-session" };
  return { user: (await atom!.kernel.byUrn("user/root"))!.id, how: "session", session: "a-session" };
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

const as = (who: "guest" | "homeless" | "root") =>
  page!.evaluate(who === "root" ? `document.cookie = "as=; max-age=0; path=/"` : `document.cookie = "as=${who}; path=/"`);

/** Types text into the active ⌘K combobox input (triggering Preact's onInput). */
const typeInFind = (text: string) =>
  page!.evaluate(`(() => {
    const input = document.querySelector(".find-input");
    if (!input) throw new Error("no .find-input");
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);

/** Dispatches a keydown event on the target (window or activeElement). */
const key = (k: string, opts: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean } = {}, onWindow = false) =>
  page!.evaluate(`(${onWindow ? "window" : "(document.activeElement || window)"}).dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, metaKey: ${Boolean(opts.metaKey)}, ctrlKey: ${Boolean(opts.ctrlKey)}, shiftKey: ${Boolean(opts.shiftKey)}, bubbles: true, cancelable: true }))`);

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    askedBy: standingAskers(() => atom!.kernel, tested),
    askedOnHost: tested as unknown as (req: Request) => Asker,
  });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;
  const rootId = (await kernel.byUrn("user/root"))!.id;
  const mine = (await kernel.child((await kernel.byUrn("userdirs"))!.id, rootId))!.id;
  ids.mine = mine;

  await kernel.transaction(async tx => {
    ids.work = (await tx.create({ parent_id: mine, doc: { name: "Work", type: "atom.folder" } })).id;
    ids.report = (await tx.create({ parent_id: ids.work, doc: { name: "Quarterly Report", type: "atom" } })).id;
    await tx.create({ parent_id: ids.work, doc: { name: "All hands", type: "atom" } });
    for (let i = 1; i <= 12; i++) await tx.create({ parent_id: ids.work, doc: { name: `Allotment ${i}`, type: "atom" } });
    ids.turkish = (await tx.create({ parent_id: ids.work, doc: { name: "Işık Ölçümleri", type: "atom" } })).id;
    // SR9: searchable note type and atoms for text passage, MK13 RTL override + markup, and near match
    const types = (await tx.byUrn("types"))!;
    await tx.create({
      parent_id: types.id,
      doc: { name: "sr9.note", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
    });
    ids.bidiFolder = (await tx.create({ parent_id: ids.work, doc: { name: "Dir\u202eSafe", type: "atom.folder" } })).id;
    ids.bidiNote = (
      await tx.create({
        parent_id: ids.bidiFolder,
        doc: { name: "Field Journal", type: "sr9.note", body: "Intro \u202e<b>lantern</b> harbor notes" },
      })
    ).id;
    // Multi-tier query "beacon": name match, text match, and near match together under single "Atoms" heading
    ids.beaconName = (await tx.create({ parent_id: ids.work, doc: { name: "beacon tower", type: "atom" } })).id;
    ids.beaconText = (await tx.create({ parent_id: ids.work, doc: { name: "harbor log", type: "sr9.note", body: "watch the beacon light at dusk" } })).id;
    ids.beaconNear = (await tx.create({ parent_id: ids.work, doc: { name: "baecon", type: "atom" } })).id;
    ids.nearAtom = (await tx.create({ parent_id: ids.work, doc: { name: "compass", type: "atom" } })).id;
    // User with no directory (to prove `My Atoms` is omitted when `directory` is null).
    ids.homeless = (await tx.create({ parent_id: (await tx.byUrn("users"))!.id, doc: { name: "homeless@atom.test", type: "atom.user" } })).id;
    // Another user and their directory with a note inside (to prove no user id ever appears in search paths).
    ids.otherUser = (await tx.create({ parent_id: (await tx.byUrn("users"))!.id, doc: { name: "ada@atom.test", type: "atom.user" } })).id;
    ids.otherDir = (await tx.create({ parent_id: (await tx.byUrn("userdirs"))!.id, doc: { name: ids.otherUser, type: "atom.user.directory" } })).id;
    ids.otherNote = (await tx.create({ parent_id: ids.otherDir, doc: { name: "Ada Roadmap", type: "atom" } })).id;
    // 25 similarly named atoms to trigger `more: true` (default search limit is 20).
    for (let i = 1; i <= 25; i++) {
      await tx.create({ parent_id: ids.work, doc: { name: `bulk-match-${String(i).padStart(2, "0")}`, type: "atom" } });
    }
  }, rootId);

  // Publish and allow an app (`viewer`) that opens folders.
  const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
  expect((await ask("PUT", `/api/v1/registry/@sc7/viewer/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  expect((await ask("PUT", "/api/v1/registry/@sc7/viewer/1.0.0", { kind: "fnet.flow", doc: { app: { entry: ENTRY, opens: ["atom.folder"], asks: ["atom.get"] } }, files: { build: sent.digest } })).status).toBe(201);
  expect((await ask("PUT", "/api/v1/registry/@sc7/viewer/1.0.0/app", { app: true, opens: ["atom.folder"], grants: ["atom.get"] })).status).toBe(200);

  page = await openChrome(chrome);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.go(origin);
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

describe.skipIf(chrome === null)("⌘K search box (SC6, SC7)", () => {
  test("SC6 opens via platform shortcut from any view (not signed out, not Shift+mod), side button, phone top bar (all views) and app band over open frame; ARIA combobox/listbox; Esc, Cancel and scrim click close and restore focus", async () => {
    const isMac = await page!.evaluate<boolean>(`/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)`);
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const wrongMod = isMac ? { ctrlKey: true } : { metaKey: true };

    // Does not open when signed out.
    await as("guest");
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".sign-in")`)).toBe(true);
    await key("k", mod, true);
    await nextFrames(page!);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".find-box")`)).toBe(true);

    await as("root");
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".home") && document.querySelector(".side-search")`)).toBe(true);

    // Focus a specific button before opening via shortcut so we can verify focus restoration on Esc.
    await page!.evaluate(`document.querySelector(".side-place")?.focus()`);
    // Wrong modifier and Shift+modifier do NOT open the box.
    await key("k", wrongMod, true);
    await key("k", { ...mod, shiftKey: true }, true);
    await nextFrames(page!);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".find-box")`)).toBe(true);

    // Platform shortcut opens the box.
    await key("k", mod, true);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);

    // ARIA combobox + listbox + options structure (and background shell marked inert).
    // FL4/FL14/FL16/MK7/Part 6a: wait for passive admin Vault check in ⌘K Places so optionCount includes Bin + Vault + Settings + built-in @avioos/editor deterministically.
    expect(await page!.until(`document.querySelectorAll('#find-listbox [role="option"]').length === 11`)).toBe(true);
    const aria = await page!.evaluate<{
      dialogRole: string | null;
      modal: string | null;
      inputRole: string | null;
      autocomplete: string | null;
      expanded: string | null;
      controls: string | null;
      activeId: string | null;
      listboxRole: string | null;
      optionCount: number;
      firstSelected: string | null;
      secondSelected: string | null;
      focused: boolean;
      shellInert: boolean;
    }>(`(() => {
      const box = document.querySelector(".find-box");
      const input = document.querySelector(".find-input");
      const list = document.querySelector("#find-listbox");
      const opts = list?.querySelectorAll('[role="option"]') ?? [];
      return {
        dialogRole: box?.getAttribute("role") ?? null,
        modal: box?.getAttribute("aria-modal") ?? null,
        inputRole: input?.getAttribute("role") ?? null,
        autocomplete: input?.getAttribute("aria-autocomplete") ?? null,
        expanded: input?.getAttribute("aria-expanded") ?? null,
        controls: input?.getAttribute("aria-controls") ?? null,
        activeId: input?.getAttribute("aria-activedescendant") ?? null,
        listboxRole: list?.getAttribute("role") ?? null,
        optionCount: opts.length,
        firstSelected: opts[0]?.getAttribute("aria-selected") ?? null,
        secondSelected: opts[1]?.getAttribute("aria-selected") ?? null,
        focused: document.activeElement === input,
        shellInert: Boolean(document.querySelector(".shell")?.hasAttribute("inert")),
      };
    })()`);
    expect(aria).toEqual({
      dialogRole: "dialog",
      modal: "true",
      inputRole: "combobox",
      autocomplete: "list",
      expanded: "true",
      controls: "find-listbox",
      activeId: "find-opt-place:home",
      listboxRole: "listbox",
      optionCount: 11, // Home, Waiting, My Atoms, Atoms, Sites, Activity, Vault + built-in @avioos/editor + viewer app
      firstSelected: "true",
      secondSelected: "false",
      focused: true,
      shellInert: true,
    });

    // Clicking INSIDE `.find-box` does NOT close it.
    await page!.evaluate(`document.querySelector(".find-box").dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
    await nextFrames(page!);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".find-box")`)).toBe(true);

    // Escape closes and restores focus to the sidebar button.
    await key("Escape");
    expect(await page!.until(`!document.querySelector(".find-box") && document.activeElement?.classList.contains("side-place")`)).toBe(true);

    // Shortcut also works from Atoms and Sites.
    await page!.go(`${origin}/sites`);
    expect(await page!.until(`document.querySelector(".sites")`)).toBe(true);
    await key("k", mod, true);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await key("Escape");
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);

    // Side button opens the box; clicking the scrim closes it and restores focus to the side button.
    await page!.evaluate(`(() => { const b = document.querySelector(".side-search"); b.focus(); b.click(); })()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".find-scrim").dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
    expect(await page!.until(`!document.querySelector(".find-box") && document.activeElement?.classList.contains("side-search")`)).toBe(true);

    // On an app's band (AppView): search button opens the box over the open app frame.
    await page!.go(`${origin}/atoms/${ids.work}`);
    if (!(await page!.evaluate<boolean>(`Boolean(document.querySelector(".atoms-info-pane"))`))) {
      expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    }
    expect(await page!.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Open in Viewer")`)).toBe(true);
    expect(await page!.press("Open in Viewer")).toBe(true);
    await page!.until(`document.querySelector(".app-view") || document.querySelector(".consent-title")`);
    if (await page!.evaluate<boolean>(`!!document.querySelector(".consent-title")`)) {
      await page!.until(`(() => { const b = [...document.querySelectorAll("dialog[open] .sheet-actions button")].find(x => x.textContent?.trim() === "Allow"); return b && !b.disabled; })()`);
      expect(await page!.press("Allow")).toBe(true);
    }
    expect(await page!.until(`document.querySelector(".app-view")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`(() => { const b = document.querySelector('.app-view button[aria-label="Search"]'); if (!b) return false; b.click(); return true; })()`)).toBe(true);
    expect(await page!.until(`document.querySelector(".find-box") && document.querySelector(".app-view")`)).toBe(true);
    await key("Escape");
    expect(await page!.until(`!document.querySelector(".find-box") && document.querySelector(".app-view")`)).toBe(true);

    // On a phone: search button in the top bar works on Home, Atoms, Sites, and You.
    await resize(page!, { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
    try {
      for (const path of ["/", "/waiting", "/atoms", "/sites", "/activity", "/you"]) {
        await page!.go(`${origin}${path}`);
        expect(
          await page!.until(
            `(() => { const b = document.querySelector('button[aria-label="Search"]'); if (!b) return false; b.click(); return true; })()`,
          ),
        ).toBe(true);
        expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
        await page!.press("Cancel");
        expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
      }
    } finally {
      await resize(page!, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 30_000);

  test("SC7 finds places and apps at once (substring too), atoms after 120 ms debounce with abort of superseded searches, shows Folder/Document kind icons and My Atoms / user names, opens on Enter or click, retries offline, and keeps nothing", async () => {
    // A user with no directory does not see `My Atoms` in Places.
    await as("homeless");
    await page!.go(origin);
    expect(await clickWhen(page!, `document.querySelector(".side-search")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    const homelessPlaces = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="option"] .row-title')].map(e => e.textContent.trim())`);
    expect(homelessPlaces).not.toContain("My Atoms");
    expect(homelessPlaces).not.toContain("Vault");
    expect(homelessPlaces).toContain("Home");
    await key("Escape");

    await as("root");
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".side-search") && document.querySelector(".home-title")`)).toBe(true);

    // Instrument fetch on the page to verify 120 ms debounce and abort of in-flight search requests.
    await page!.evaluate(`(() => {
      window.__searches = [];
      const real = window.fetch.bind(window);
      window.fetch = (url, init) => {
        if (typeof url === "string" && url === "/api/v1/search") {
          const entry = { body: JSON.parse(init.body), aborted: false };
          window.__searches.push(entry);
          init.signal?.addEventListener("abort", () => { entry.aborted = true; });
          if (window.__holdNextSearch) {
            window.__holdNextSearch = false;
            return new Promise((resolve, reject) => {
              let done = false;
              window.__releaseHeldSearch = () => {
                if (done) return;
                done = true;
                real(url, init).then(resolve, reject);
              };
              init.signal?.addEventListener("abort", () => {
                if (done) return;
                done = true;
                reject(new DOMException("Aborted", "AbortError"));
              });
            });
          }
        }
        return real(url, init);
      };
    })()`);

    // The 120 ms rest waits for the test, not for the clock.
    const rests = await holdTimers(page!, 120);

    // Places ("tom") and apps ("iew") match at once, by a part of their name, before any search is asked for.
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await typeInFind("tom");
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="option"] .row-title')].map(e => e.textContent.trim())`)).toEqual(["My Atoms", "Atoms"]);
    expect(await page!.evaluate<number>(`window.__searches.length`)).toBe(0);

    // Clear button clears the query immediately.
    await page!.evaluate(`document.querySelector('button[aria-label="Clear search"]').click()`);
    expect(await page!.evaluate<string>(`document.querySelector(".find-input").value`)).toBe("");

    await typeInFind("iew");
    expect(await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="option"] .row-title')].map(e => e.textContent.trim())`)).toEqual(["Viewer"]);
    expect(await page!.evaluate<number>(`window.__searches.length`)).toBe(0);

    // Typing on ends the rest of the words before: of three words one after the other, only the last is asked for.
    for (const words of ["q", "qu", "quart"]) {
      const begun = await rests.begun();
      await typeInFind(words);
      // Its own rest has begun, and is the only one.
      expect(await page!.until(`window.__held.begun() > ${begun} && window.__held.waiting() === 1`)).toBe(true);
    }
    expect(await page!.evaluate<number>(`window.__searches.length`)).toBe(0);
    expect(await rests.runOut()).toBe(1);
    await rests.release();
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].some(e => e.textContent.trim() === "Quarterly Report")`)).toBe(true);
    expect(await page!.evaluate<string[]>(`window.__searches.map(each => each.body.q)`)).toEqual(["quart"]);

    // Document atom result shows kind icon (`svg.icon.kind`), kind word (`Document`), and way starting at `My Atoms` — never raw type or user id.
    const reportRow = await page!.evaluate<{ detail: string; hasKindIcon: boolean }>(`(() => {
      const opt = document.querySelector('[role="option"]');
      return {
        detail: opt?.querySelector(".row-detail")?.textContent?.trim() ?? "",
        hasKindIcon: Boolean(opt?.querySelector("svg.atom-kind-icon")),
      };
    })()`);
    expect(reportRow).toEqual({ detail: "Document · My Atoms › Work", hasKindIcon: true });
    expect(reportRow.detail).not.toContain(ids.mine!);
    expect(reportRow.detail).not.toContain("atom.folder");

    // Folder atom result (`Work`) AND singleton seed root (`gateway`) show Folder kind icon and `Folder` word.
    await typeInFind("Work");
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].some(e => e.textContent.trim() === "Work")`)).toBe(true);
    const workRow = await page!.evaluate<{ detail: string; hasKindIcon: boolean }>(`(() => {
      const opt = [...document.querySelectorAll('[role="option"]')].find(e => e.querySelector(".row-title")?.textContent?.trim() === "Work");
      return { detail: opt?.querySelector(".row-detail")?.textContent?.trim() ?? "", hasKindIcon: Boolean(opt?.querySelector("svg.atom-kind-icon")) };
    })()`);
    expect(workRow).toEqual({ detail: "Folder · My Atoms", hasKindIcon: true });

    await typeInFind("gateway");
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].filter(e => e.textContent.trim() === "gateway").length >= 2`)).toBe(true);
    const gwDetails = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="option"]')].filter(e => e.querySelector(".row-title")?.textContent?.trim() === "gateway").map(e => e.querySelector(".row-detail")?.textContent?.trim() ?? "").sort()`);
    expect(gwDetails).toEqual(["Document · system › types", "Folder"]);

    // In-flight search is aborted when a newer query is typed (and Turkish i folding finds `Işık Ölçümleri` via `işık`).
    const beforeAbortCount = await page!.evaluate<number>(`window.__searches.length`);
    await page!.evaluate(`window.__holdNextSearch = true`);
    await typeInFind("Report");
    expect(await page!.until(`window.__searches.length === ${beforeAbortCount + 1}`)).toBe(true);
    await typeInFind("işık");
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].some(e => e.textContent.trim() === "Işık Ölçümleri")`)).toBe(true);
    await page!.evaluate(`window.__releaseHeldSearch()`);
    const afterAbort = await page!.evaluate<Array<{ body: { q: string }; aborted: boolean }>>(`window.__searches`);
    expect(afterAbort[beforeAbortCount]!.body.q).toBe("Report");
    expect(afterAbort[beforeAbortCount]!.aborted).toBe(true);
    expect(afterAbort[beforeAbortCount + 1]!.body.q).toBe("işık");

    // Another user's directory in search results resolves to their user name (never their user id).
    await typeInFind("Ada Roadmap");
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-detail')].some(e => e.textContent.includes("ada@atom.test"))`)).toBe(true);
    const adaDetail = await page!.evaluate<string>(`document.querySelector('[role="option"] .row-detail')?.textContent?.trim() ?? ""`);
    expect(adaDetail).toContain("ada@atom.test");
    expect(adaDetail).not.toContain(ids.otherUser!);

    // `more: true` shows the footer hint to type a longer name (outside the listbox).
    await typeInFind("bulk-match-");
    expect(await page!.until(`document.querySelector(".find-hint")?.textContent?.includes("longer name")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector("#find-listbox .find-hint")`)).toBe(true);

    // Enter opens the atom (`/atoms/<id>`).
    await typeInFind("Quarterly");
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].some(e => e.textContent.trim() === "Quarterly Report")`)).toBe(true);
    await key("Enter");
    expect(await page!.until(`!document.querySelector(".find-box") && location.pathname === "/atoms/${ids.report}"`)).toBe(true);

    // Enter on `My Atoms` opens the user's own directory.
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    // SC7: nothing was kept from the previous search.
    expect(await page!.evaluate<string>(`document.querySelector(".find-input").value`)).toBe("");
    await key("ArrowDown"); // 1 = Waiting
    await key("ArrowDown"); // 2 = My Atoms
    await key("Enter");
    // FL2: with show_system_atoms off by default, My Atoms is the sole visible root so /atoms opens ids.mine directly in Explorer.
    expect(await page!.until(`!document.querySelector(".find-box") && location.pathname === "/atoms" && document.querySelector(".atoms-explorer") !== null && document.title === "My Atoms \\u2013 avioos"`)).toBe(true);

    // Enter on an app opens Home with that app focused and highlighted; selecting the same app again while already on Home refocuses it.
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await typeInFind("viewer");
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].some(e => e.textContent.trim() === "Viewer")`)).toBe(true);
    await key("Enter");
    expect(await page!.until(`!document.querySelector(".find-box") && location.pathname === "/settings/apps" && document.querySelector(".ld-card.chosen .ld-card-title")?.textContent?.trim() === "Viewer"`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.classList.contains("chosen") ?? false`);

    // Repeat selection of the same app while already on Home still focuses it.
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await typeInFind("viewer");
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].some(e => e.textContent.trim() === "Viewer")`)).toBe(true);
    await key("Enter");
    expect(await page!.until(`!document.querySelector(".find-box") && location.pathname === "/settings/apps" && document.activeElement?.classList.contains("chosen")`)).toBe(true);

    // ArrowDown / ArrowUp navigation and Enter on a place (`Sites`), plus mouse click on an option (`Home`).
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await key("ArrowDown"); // 1 Waiting
    await key("ArrowDown"); // 2 My Atoms
    await key("ArrowDown"); // 3 Atoms
    await key("ArrowDown"); // 4 Bin
    await key("ArrowDown"); // 5 Sites
    expect(await page!.evaluate<string>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBe("find-opt-place:sites");
    await key("ArrowDown"); // 6 Activity
    await key("ArrowUp"); // back to 5 Sites
    expect(await page!.evaluate<string>(`document.querySelector(".find-input").getAttribute("aria-activedescendant")`)).toBe("find-opt-place:sites");
    await key("Enter");
    expect(await page!.until(`!document.querySelector(".find-box") && location.pathname === "/sites"`)).toBe(true);

    // Clicking an option opens it directly.
    await page!.evaluate(`document.querySelector(".side-search").click()`);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
    await page!.evaluate(`document.getElementById("find-opt-place:home").click()`);
    expect(await page!.until(`!document.querySelector(".find-box") && location.pathname === "/" && !document.querySelector(".home .waiting") && (document.querySelector(".home-title") || document.querySelector(".home-first"))`)).toBe(true);

    // SC7: nothing of a search kept in browser storage or the URL (the side bar's choice may be there, UX21).
    const kept = await page!.evaluate<{ stored: string; search: string }>(
      `({ stored: [localStorage, sessionStorage].flatMap(store => Object.keys(store).map(key => key + "=" + store.getItem(key))).join("\\n"), search: location.search })`,
    );
    expect(kept.search).toBe("");
    for (const typed of ["Report", "işık", "ışık", "Işık"]) expect(kept.stored.toLocaleLowerCase("tr")).not.toContain(typed.toLocaleLowerCase("tr"));
    expect(kept.stored.split("\n").filter(line => line !== "" && !line.startsWith("atom.side-bar="))).toEqual([]);

    // Offline search shows failure banner once with Try again while still matching local places; Try again recovers online.
    await goOffline(page!);
    try {
      await page!.evaluate(`document.querySelector(".side-search").click()`);
      expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);
      await typeInFind("Quarterly");
      expect(await page!.until(`document.querySelector(".find-box .banner.failure .banner-text")?.textContent === ${JSON.stringify(SAID["network.failed"])}`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!!document.querySelector(".find-box .banner-action")`)).toBe(true);
    } finally {
      await goOnline(page!);
    }
    expect(await page!.press("Try again")).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll('[role="option"] .row-title')].some(e => e.textContent.trim() === "Quarterly Report") && !document.querySelector(".find-box .banner")`)).toBe(true);
    await key("Escape");
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
  }, 30_000);

  test("SC7 what is shown as chosen stays chosen while the list changes around it; other words, Clear, and the chosen item going away choose the first", async () => {
    await as("root");
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".side-search") && document.querySelector(".home-title")`)).toBe(true);
    // The agents' answer is held back until it is let go, so that `Stop all agents` comes late, between the places and the apps; and, when told to, a search's.
    const HOLD = `(() => {
      const real = window.fetch.bind(window);
      const held = (window.heldBack = { real, agents: null, search: null, holdSearch: false });
      window.fetch = (url, init) => {
        if (String(url).startsWith("/api/v1/me/agents")) {
          return new Promise(resolve => {
            held.agents = () => resolve(new Response(JSON.stringify({ agents: [{ stopped: null }] }), { status: 200, headers: { "content-type": "application/json" } }));
          });
        }
        if (url === "/api/v1/search" && held.holdSearch) return new Promise((resolve, reject) => (held.search = () => real(url, init).then(resolve, reject)));
        return real(url, init);
      };
    })()`;
    await page!.evaluate(HOLD);
    const titles = `[...document.querySelectorAll('[role="option"] .row-title')].map(e => e.textContent.trim())`;
    const chosenIs = (title: string) => `document.getElementById(document.querySelector(".find-input").getAttribute("aria-activedescendant"))?.querySelector(".row-title")?.textContent?.trim() === ${JSON.stringify(title)}`;
    const chosen = () => page!.evaluate<string>(`document.getElementById(document.querySelector(".find-input").getAttribute("aria-activedescendant")).querySelector(".row-title").textContent.trim()`);
    const opened = async () => {
      await page!.evaluate(`window.heldBack.agents = null; document.querySelector(".side-search").click()`);
      expect(await page!.until(`document.querySelector(".find-box") && window.heldBack.agents !== null && ${titles}.includes("Viewer")`)).toBe(true);
      expect(await page!.evaluate<string[]>(titles)).not.toContain("Stop all agents");
    };
    const late = async () => {
      await page!.evaluate(`window.heldBack.agents()`);
      expect(await page!.until(`${titles}.includes("Stop all agents")`)).toBe(true);
    };
    const closed = async () => {
      await key("Escape");
      expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
    };
    try {
      // An item chosen with the arrow keys: one above the late item, and one the late item moves down, which stays in sight.
      for (const [keyName, title] of [["ArrowDown", "Waiting"], ["ArrowUp", "Viewer"]] as const) {
        await opened();
        await key(keyName);
        expect(await page!.until(chosenIs(title))).toBe(true);
        await late();
        expect(await chosen()).toBe(title);
        expect(
          await page!.until(`(() => { const row = document.getElementById(document.querySelector(".find-input").getAttribute("aria-activedescendant")).getBoundingClientRect(), box = document.querySelector(".find-body").getBoundingClientRect(); return row.top >= box.top - 1 && row.bottom <= box.bottom + 1; })()`),
        ).toBe(true);
        await closed();
      }

      // The first, which no key chose: a late item that takes the first place does not take Enter from it.
      await opened();
      await typeInFind("all");
      expect(await page!.until(`${titles}.includes("All hands")`)).toBe(true);
      const first = await chosen();
      expect(first).toBe((await page!.evaluate<string[]>(titles))[0]!);
      await late();
      expect((await page!.evaluate<string[]>(titles))[0]).toBe("Stop all agents");
      expect(await chosen()).toBe(first);
      await closed();

      // Other words choose the first again, also when the chosen item still matches them; a space after them, which changes nothing found, does not; Clear does.
      await opened();
      await key("ArrowUp");
      expect(await page!.until(chosenIs("Viewer"))).toBe(true);
      await typeInFind("e");
      expect(await page!.until(chosenIs("Home"))).toBe(true);
      expect(await page!.evaluate<string[]>(titles)).toContain("Viewer");
      await key("ArrowDown");
      expect(await page!.until(`!(${chosenIs("Home")})`)).toBe(true);
      const second = await chosen();
      await typeInFind("e ");
      // timer-wait: confirm space does not reset the chosen item
      await Bun.sleep(50);
      expect(await chosen()).toBe(second);
      expect(await page!.press("Clear search")).toBe(true);
      expect(await page!.until(chosenIs("Home"))).toBe(true);

      // The atoms of the words before are shown until the answer to these comes. One chosen among them stays where the answer has it too ...
      await typeInFind("bulk-match-");
      expect(await page!.until(`${titles}.filter(t => t.startsWith("bulk-match-")).length === 20`)).toBe(true);
      const has = (await page!.evaluate<string[]>(titles)).filter(t => t.startsWith("bulk-match-0"));
      const choose = async (title: string) => {
        for (let i = 0; i < 30 && (await chosen()) !== title; i++) {
          await key("ArrowDown");
          await page!.evaluate(`new Promise(done => requestAnimationFrame(() => done(true)))`);
        }
        expect(await chosen()).toBe(title);
      };
      const letGo = async () => {
        expect(await page!.until(`window.heldBack.search !== null`)).toBe(true);
        await page!.evaluate(`window.heldBack.search(); window.heldBack.search = null`);
      };
      await page!.evaluate(`window.heldBack.holdSearch = true`);
      await typeInFind("bulk-match-0");
      await choose(has.at(-1)!);
      await letGo();
      expect(await page!.until(`${titles}.length > 0 && ${titles}.every(t => t.startsWith("bulk-match-0"))`)).toBe(true);
      expect(await chosen()).toBe(has.at(-1)!);
      // ... and where it goes, the first is chosen.
      await typeInFind("bulk-match-1");
      await choose(has.at(-1)!);
      await letGo();
      expect(await page!.until(`${titles}.length > 0 && ${titles}.every(t => t.startsWith("bulk-match-1"))`)).toBe(true);
      expect(await chosen()).toBe((await page!.evaluate<string[]>(titles))[0]!);
      await page!.evaluate(`window.heldBack.holdSearch = false`);
      await closed();

      // A first atom of the words before gives way to the first atom of the answer to these, also where the answer has it too ...
      await opened();
      await typeInFind("harbor");
      expect(await page!.until(chosenIs("harbor log"))).toBe(true);
      await page!.evaluate(`window.heldBack.holdSearch = true`);
      await typeInFind("beacon");
      expect(await page!.until(`window.heldBack.search !== null`)).toBe(true);
      expect(await chosen()).toBe("harbor log");
      await letGo();
      expect(await page!.until(chosenIs("beacon tower"))).toBe(true);
      expect(await page!.evaluate<string[]>(titles)).toContain("harbor log");
      // ... and to nothing else that comes before that answer.
      await page!.evaluate(`window.heldBack.holdSearch = false`);
      await typeInFind("al");
      expect(await page!.until(`${titles}.includes("All hands")`)).toBe(true);
      const older = await chosen();
      await page!.evaluate(`window.heldBack.holdSearch = true`);
      await typeInFind("all");
      expect(await page!.until(`window.heldBack.search !== null`)).toBe(true);
      await late();
      expect((await page!.evaluate<string[]>(titles))[0]).toBe("Stop all agents");
      expect(await chosen()).toBe(older);
      await letGo();
      expect(await page!.until(`!document.querySelector(".find-box .waiting")`)).toBe(true);
      expect(await chosen()).toBe((await page!.evaluate<string[]>(titles))[1]!);
      await page!.evaluate(`window.heldBack.holdSearch = false`);
      await closed();

      // A list scrolled by hand while the first is chosen is not scrolled back to it by a late item (Chrome keeps the row in its place besides).
      await resize(page!, { width: 390, height: 480, deviceScaleFactor: 2, mobile: true }, `innerHeight === 480 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
      try {
        await page!.go(origin);
        expect(await page!.until(`document.querySelector('button[aria-label="Search"]')`)).toBe(true);
        await page!.evaluate(HOLD);
        await page!.evaluate(`document.querySelector('button[aria-label="Search"]').click()`);
        expect(await page!.until(`document.querySelector(".find-box") && window.heldBack.agents !== null`)).toBe(true);
        await typeInFind("all");
        expect(await page!.until(`${titles}.includes("Allotment 12")`)).toBe(true);
        const row = `[...document.querySelectorAll('[role="option"]')].find(e => e.querySelector(".row-title").textContent.trim() === "Allotment 12")`;
        await page!.evaluate(`${row}.scrollIntoView({ block: "center" })`);
        const at = await page!.evaluate<number>(`${row}.getBoundingClientRect().top`);
        await late();
        await page!.evaluate(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
        expect(Math.abs((await page!.evaluate<number>(`${row}.getBoundingClientRect().top`)) - at)).toBeLessThan(2);
        await closed();
      } finally {
        await resize(page!, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
      }
    } finally {
      await page!.evaluate(`window.fetch = window.heldBack.real; delete window.heldBack`);
    }
  }, 30_000);

  test("SR9 marks matched ranges on name, passage under way (MK13 RTL override as sign with marks on right chars, never markup), and near; reads reason aloud; no extra headings; contrast in light and dark; nothing kept", async () => {
    await as("root");
    await page!.go(origin);
    expect(await clickWhen(page!, `document.querySelector(".side-search")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".find-box")`)).toBe(true);

    // 1. Name match: mark on matched piece, `<bdi dir="auto">`, screen-reader "in the name"
    await typeInFind("quart");
    expect(await page!.until(`document.querySelector('[role="option"] .row-title mark.mark')?.textContent === "Quart"`)).toBe(true);
    const nameCheck = await page!.evaluate<{ markText: string; bdiDir: string | null; srText: string; headings: string[] }>(`(() => {
      const opt = document.querySelector('[aria-labelledby="find-group-atoms"] [role="option"]');
      return {
        markText: opt?.querySelector(".row-title mark.mark")?.textContent ?? "",
        bdiDir: opt?.querySelector(".row-title bdi")?.getAttribute("dir") ?? null,
        srText: opt?.querySelector(".visually-hidden")?.textContent?.trim() ?? "",
        headings: [...document.querySelectorAll(".find-results .section-heading")].map(e => e.textContent.trim()),
      };
    })()`);
    expect(nameCheck).toEqual({ markText: "Quart", bdiDir: "auto", srText: "in the name", headings: ["In Atoms"] });

    // 2. Text match: passage under the way, RTL override (\u202e) shown as ‹U+202E› in BOTH ancestor way and passage, marks STILL on "lantern", <b> never parsed as HTML, "in the text" before passage
    await typeInFind("lantern");
    expect(await page!.until(`document.querySelector('[aria-labelledby="find-group-atoms"] .find-passage mark.mark')?.textContent === "lantern"`)).toBe(true);
    const textCheck = await page!.evaluate<{
      detailText: string;
      passageText: string;
      markTexts: string[];
      hasRawBTag: boolean;
      bdiDir: string | null;
      detailBdiCount: number;
      srText: string;
      srBeforePassage: boolean;
      headings: string[];
      underWay: boolean;
    }>(`(() => {
      const opt = document.querySelector('[aria-labelledby="find-group-atoms"] [role="option"]');
      const detail = opt?.querySelector(".row-detail");
      const passage = opt?.querySelector(".find-passage");
      const sr = opt?.querySelector(".visually-hidden");
      return {
        detailText: detail?.textContent ?? "",
        passageText: passage?.textContent ?? "",
        markTexts: [...(passage?.querySelectorAll("mark.mark") ?? [])].map(m => m.textContent ?? ""),
        hasRawBTag: Boolean(passage?.querySelector("b")),
        bdiDir: passage?.querySelector("bdi")?.getAttribute("dir") ?? null,
        detailBdiCount: detail?.querySelectorAll('bdi[dir="auto"]').length ?? 0,
        srText: sr?.textContent?.trim() ?? "",
        srBeforePassage: Boolean(sr && passage && (sr.compareDocumentPosition(passage) & Node.DOCUMENT_POSITION_FOLLOWING)),
        headings: [...document.querySelectorAll(".find-results .section-heading")].map(e => e.textContent.trim()),
        underWay: Boolean(detail && passage && (detail.compareDocumentPosition(passage) & Node.DOCUMENT_POSITION_FOLLOWING)),
      };
    })()`);
    expect(textCheck.detailText).toContain("‹U+202E›");
    expect(textCheck.detailText).not.toContain("\u202e");
    expect(textCheck.detailBdiCount).toBeGreaterThanOrEqual(3);
    expect(textCheck.passageText).toContain("‹U+202E›");
    expect(textCheck.passageText).not.toContain("\u202e");
    expect(textCheck.passageText).toContain("<b>lantern</b>");
    expect(textCheck.markTexts).toEqual(["lantern"]);
    expect(textCheck.hasRawBTag).toBe(false);
    expect(textCheck.bdiDir).toBe("auto");
    expect(textCheck.srText).toBe("in the text");
    expect(textCheck.srBeforePassage).toBe(true);
    expect(textCheck.headings).toEqual(["In Atoms"]);
    expect(textCheck.underWay).toBe(true);

    // 3. Combined name + text + near under single "Atoms" heading: verify order and WCAG AA (>= 4.5:1) contrast on BOTH focused (.row.focus) and unfocused rows in light & dark mode!
    await typeInFind("beacon");
    expect(await page!.until(`document.querySelectorAll('[aria-labelledby="find-group-atoms"] [role="option"]').length === 3`)).toBe(true);
    const combined = await page!.evaluate<{ reasons: string[]; headings: string[]; marks: string[] }>(`(() => {
      const opts = [...document.querySelectorAll('[aria-labelledby="find-group-atoms"] [role="option"]')];
      return {
        reasons: opts.map(o => o.querySelector(".visually-hidden")?.textContent?.trim() ?? ""),
        headings: [...document.querySelectorAll(".find-results .section-heading")].map(e => e.textContent.trim()),
        marks: opts.map(o => o.querySelector("mark.mark")?.textContent ?? ""),
      };
    })()`);
    expect(combined).toEqual({ reasons: ["in the name", "in the text", "near"], headings: ["In Atoms"], marks: ["beacon", "beacon", "baecon"] });

    // Compute real WCAG AA contrast ratio (>= 4.5) in Chrome for BOTH focused row (opt 0) and unfocused row (opt 1) in light and dark mode
    const markContrasts = async () =>
      page!.evaluate<{ focused: number; unfocused: number; focusedBg: string; unfocusedBg: string; rowBg: string; selectedToken: string }>(`(() => {
        const parse = (rgb) => {
          const m = rgb.match(/\\d+/g).map(Number);
          return m.slice(0, 3);
        };
        const lum = ([r, g, b]) => {
          const ch = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
          return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
        };
        const ratio = (a, b) => {
          const la = lum(parse(a)), lb = lum(parse(b));
          return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
        };
        const opts = [...document.querySelectorAll('[aria-labelledby="find-group-atoms"] [role="option"]')];
        const m0 = getComputedStyle(opts[0].querySelector("mark.mark"));
        const m1 = getComputedStyle(opts[1].querySelector("mark.mark"));
        const rowBg = getComputedStyle(opts[0].querySelector(".row.focus")).backgroundColor;
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--selected-row)";
        document.body.append(probe);
        const selectedToken = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return {
          focused: ratio(m0.color, m0.backgroundColor),
          unfocused: ratio(m1.color, m1.backgroundColor),
          focusedBg: m0.backgroundColor,
          unfocusedBg: m1.backgroundColor,
          rowBg,
          selectedToken,
        };
      })()`);
    await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    const lightRatios = await markContrasts();
    await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    const darkRatios = await markContrasts();
    await page!.send("Emulation.setEmulatedMedia", { features: [] });
    expect(lightRatios.focused).toBeGreaterThanOrEqual(4.5);
    expect(lightRatios.unfocused).toBeGreaterThanOrEqual(4.5);
    expect(darkRatios.focused).toBeGreaterThanOrEqual(4.5);
    expect(darkRatios.unfocused).toBeGreaterThanOrEqual(4.5);
    expect(lightRatios.unfocusedBg).not.toBe(darkRatios.unfocusedBg);
    expect(lightRatios.rowBg).toBe(lightRatios.selectedToken);
    expect(darkRatios.rowBg).toBe(darkRatios.selectedToken);

    // 4. Near match alone: "comapss" (swap typo for "compass") marks "compass", says "near", under single Atoms heading
    await typeInFind("comapss");
    expect(await page!.until(`document.querySelector('[aria-labelledby="find-group-atoms"] .row-title mark.mark')?.textContent === "compass"`)).toBe(true);
    const nearCheck = await page!.evaluate<{ markText: string; srText: string; headings: string[] }>(`(() => {
      const opt = document.querySelector('[aria-labelledby="find-group-atoms"] [role="option"]');
      return {
        markText: opt?.querySelector(".row-title mark.mark")?.textContent ?? "",
        srText: opt?.querySelector(".visually-hidden")?.textContent?.trim() ?? "",
        headings: [...document.querySelectorAll(".find-results .section-heading")].map(e => e.textContent.trim()),
      };
    })()`);
    expect(nearCheck).toEqual({ markText: "compass", srText: "near", headings: ["In Atoms"] });

    // Searching "atoms" keeps Place "Atoms" separate from the "In Atoms" results heading (no duplicate "Atoms" heading).
    await typeInFind("atoms");
    expect(await page!.until(`document.querySelectorAll(".find-results .section-heading").length >= 1`)).toBe(true);
    const atomsHeadings = await page!.evaluate<string[]>(`[...document.querySelectorAll(".find-results .section-heading")].map(e => e.textContent.trim())`);
    expect(atomsHeadings).not.toContain("Atoms");
    const placeAtomTitles = await page!.evaluate<string[]>(`[...document.querySelectorAll('[aria-labelledby="find-group-places"] .row-title')].map(e => e.textContent.trim())`);
    expect(placeAtomTitles).toContain("Atoms");
    const rolesId = (await atom!.kernel.byUrn("roles"))!.id;
    const tempRole = await atom!.kernel.create({ parent_id: rolesId, doc: { name: "sc7-id-role", type: "atom.role" } });
    await atom!.kernel.create({ parent_id: tempRole.id, doc: { name: "OMbjBvXRRtys", type: "atom.role.permission" } });
    try {
      await typeInFind("OMbjBvXRRtys");
      await nextFrames(page!);
      expect(await page!.until(`!document.querySelector(".find-box .waiting") && !!document.querySelector(".find-body .empty")`)).toBe(true);
      const idResults = await page!.evaluate<string[]>(
        `[...document.querySelectorAll('[aria-labelledby="find-group-atoms"] .row-title')].map(e => e.textContent.trim())`,
      );
      expect(idResults).toEqual([]);

      await typeInFind(ids.otherUser!);
      await nextFrames(page!);
      expect(await page!.until(`!document.querySelector(".find-box .waiting") && !!document.querySelector(".find-body .empty")`)).toBe(true);
      const userIdResults = await page!.evaluate<string[]>(
        `[...document.querySelectorAll('[aria-labelledby="find-group-atoms"] .row-title')].map(e => e.textContent.trim())`,
      );
      expect(userIdResults).toEqual([]);

      const oReqBefore = await page!.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/search")).length`);
      await typeInFind("o");
      expect(await page!.until(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/search") && e.responseEnd > 0).length > ${oReqBefore}`)).toBe(true);
      expect(await page!.until(`document.querySelectorAll('#find-listbox [role="option"]').length > 0 && !document.querySelector(".find-box .waiting")`)).toBe(true);
      const oTitles = await page!.evaluate<string[]>(
        `[...document.querySelectorAll('[aria-labelledby="find-group-atoms"] .row-title')].map(e => e.textContent.trim())`,
      );
      expect(oTitles).not.toContain("OMbjBvXRRtys");
      expect(oTitles).not.toContain(ids.otherUser!);
    } finally {
      await atom!.kernel.remove(tempRole.id);
    }

    // Nothing of passages or ranges kept in storage or URL
    await key("Escape");
    expect(await page!.until(`!document.querySelector(".find-box")`)).toBe(true);
    const kept = await page!.evaluate<{ stored: string; search: string }>(
      `({ stored: [localStorage, sessionStorage].flatMap(store => Object.keys(store).map(key => key + "=" + store.getItem(key))).join("\\n"), search: location.search })`,
    );
    expect(kept.search).toBe("");
    for (const leaked of ["lantern", "compas", "harbor"]) expect(kept.stored).not.toContain(leaked);
  }, 30_000);

  test("UX10: Search renders markdown files with AtomKindIcon", async () => {
    const md = await atom!.kernel.create({
      parent_id: ids.work!,
      doc: { name: "find-kind-unique.md", type: "atom.file.markdown", text: "# Search\n" },
    });
    try {
      await page!.go(`${origin}/`);
      expect(await page!.until(`document.querySelector(".shell") !== null`)).toBe(true);
      await pressFindKey(page!);
      expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await typeInFind("find-kind-unique");
      expect(await page!.until(`document.body.innerText.includes("find-kind-unique.md")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`Boolean(document.querySelector('[aria-labelledby="find-group-atoms"] .atom-kind-markdown'))`)).toBe(true);
      await key("Escape");
    } finally {
      await atom!.kernel.remove(md.id);
    }
  }, 60_000);

  test("UX4, UX7: Search chosen option is square edge to edge with word-aligned dividers hidden beside it", async () => {
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".shell") !== null`)).toBe(true);
    await pressFindKey(page!);
    expect(await page!.until(`document.querySelectorAll('#find-listbox [role="option"]').length >= 5`)).toBe(true);
    await key("ArrowDown");
    await key("ArrowDown");
    const places = await page!.evaluate<{
      radius: string;
      bg: string;
      selRowBg: string;
      activeBefore: string;
      nextBefore: string;
      laterBeforeDisplay: string;
      laterBeforeBorderTop: string;
      laterBeforeBg: string;
      laterTitleDiff: number;
    }>(`(() => {
      const opts = [...document.querySelectorAll('#find-listbox [role="option"]')];
      const active = opts[2];
      const row = active.querySelector('.row.option.focus');
      const probe = document.createElement('span');
      probe.style.background = 'var(--selected-row)';
      document.body.append(probe);
      const selRowBg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const laterBefore = getComputedStyle(opts[4], '::before');
      const laterTitle = opts[4].querySelector('.row-title').getBoundingClientRect();
      const laterRect = opts[4].getBoundingClientRect();
      return {
        radius: getComputedStyle(row).borderRadius,
        bg: getComputedStyle(row).backgroundColor,
        selRowBg,
        activeBefore: getComputedStyle(active, '::before').display,
        nextBefore: getComputedStyle(opts[3], '::before').display,
        laterBeforeDisplay: laterBefore.display,
        laterBeforeBorderTop: laterBefore.borderTopWidth,
        laterBeforeBg: laterBefore.backgroundColor,
        laterTitleDiff: Math.abs(laterRect.left + (parseFloat(laterBefore.left) || 0) - laterTitle.left),
      };
    })()`);
    expect(places.radius).toBe("0px");
    expect(places.bg).toBe(places.selRowBg);
    expect(places.activeBefore).toBe("none");
    expect(places.nextBefore).toBe("none");
    expect(places.laterBeforeDisplay).not.toBe("none");
    expect(places.laterBeforeBorderTop).toBe("1px");
    expect(places.laterBeforeBg).toBe("rgba(0, 0, 0, 0)");
    expect(places.laterTitleDiff).toBeLessThanOrEqual(2);

    // Atom rows (--icon-small): hairline aligns under .row-title.
    await typeInFind("bulk-match-");
    expect(await page!.until(`document.querySelectorAll('[aria-labelledby="find-group-atoms"] [role="option"]').length >= 3`)).toBe(true);
    const atomDiff = await page!.evaluate<number>(`(() => {
      const opts = [...document.querySelectorAll('[aria-labelledby="find-group-atoms"] [role="option"]')];
      const target = opts[2];
      const before = getComputedStyle(target, '::before');
      const title = target.querySelector('.row-title').getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      return Math.abs(rect.left + (parseFloat(before.left) || 0) - title.left);
    })()`);
    expect(atomDiff).toBeLessThanOrEqual(2);

    // Forced colors + dark: chosen Search option uses SelectedItem / SelectedItemText while .mark keeps Mark / MarkText.
    await page!.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "forced-colors", value: "active" },
      ],
    });
    try {
      const fc = await page!.evaluate<{ expBg: string; expFg: string; expMarkBg: string; expMarkFg: string; bg: string; fg: string; titleFg: string; detailFg: string; markBg: string; markFg: string }>(`(() => {
        const p = document.createElement("span");
        p.style.cssText = "forced-color-adjust:none;background:SelectedItem;color:SelectedItemText";
        document.body.append(p);
        const expBg = getComputedStyle(p).backgroundColor, expFg = getComputedStyle(p).color;
        p.style.cssText = "forced-color-adjust:none;background:Mark;color:MarkText";
        const expMarkBg = getComputedStyle(p).backgroundColor, expMarkFg = getComputedStyle(p).color;
        p.remove();
        const row = document.querySelector("#find-listbox .row.option.focus");
        const cs = getComputedStyle(row);
        const mark = row.querySelector(".mark");
        const ms = mark ? getComputedStyle(mark) : null;
        return {
          expBg, expFg, expMarkBg, expMarkFg,
          bg: cs.backgroundColor, fg: cs.color,
          titleFg: getComputedStyle(row.querySelector(".row-title")).color,
          detailFg: getComputedStyle(row.querySelector(".row-detail")).color,
          markBg: ms ? ms.backgroundColor : expMarkBg,
          markFg: ms ? ms.color : expMarkFg,
        };
      })()`);
      expect([fc.bg, fc.fg, fc.titleFg, fc.detailFg]).toEqual([fc.expBg, fc.expFg, fc.expFg, fc.expFg]);
      expect([fc.markBg, fc.markFg]).toEqual([fc.expMarkBg, fc.expMarkFg]);
    } finally {
      await page!.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "forced-colors", value: "none" },
        ],
      });
    }
    await key("Escape");
  }, 60_000);

  test("SR16 (D2): shows plain-text MK13-isolated heading with ellipsis and screen-reader sentence above passage, leaving rows without heading unchanged", async () => {
    const rootId = (await atom!.kernel.byUrn("user/root"))!.id;
    const mkMd = (name: string, text: string) =>
      ask("POST", "/api/v1/atoms", {
        parent_id: ids.work,
        doc: {
          name,
          type: "atom.file.markdown",
          content_type: "text/markdown",
          encoding: "utf-8",
          size: Buffer.byteLength(text, "utf8"),
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          text,
        },
      });
    const mkTxt = (name: string, text: string) =>
      ask("POST", "/api/v1/atoms", {
        parent_id: ids.work,
        doc: {
          name,
          type: "atom.file.text",
          content_type: "text/plain",
          encoding: "utf-8",
          size: Buffer.byteLength(text, "utf8"),
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          text,
        },
      });

    const created: Id[] = [];
    try {
      const mdSafe = await mkMd("d2-safe.md", "## Safe <b>Section</b> \u202ed2headingprobe\n\nFinding d2headingprobe in the body.");
      expect(mdSafe.status).toBe(201);
      created.push(mdSafe.body.id);

      const mdHeadOnly = await mkMd("d2-headonly.md", "## Only d2headingprobe Here\n\nClean body words without the term.");
      expect(mdHeadOnly.status).toBe(201);
      created.push(mdHeadOnly.body.id);

      const mdEmpty = await mkMd("d2-empty.md", "## Empty d2headingprobe Section\n\n## Next\n\nLater text.");
      expect(mdEmpty.status).toBe(201);
      created.push(mdEmpty.body.id);

      const mdRtl = await mkMd("d2-rtl.md", "## مراجعة النسخ الاحتياطي الأسبوعية\n\nDetails about d2headingprobe recovery.");
      expect(mdRtl.status).toBe(201);
      created.push(mdRtl.body.id);

      const mdLong = await mkMd(
        "d2-long.md",
        "## Comprehensive Backup Verification, Off-Site Replication, Point-in-Time Restore Testing, and Regional Failover Procedures for Production Databases\n\nDetails about d2headingprobe recovery."
      );
      expect(mdLong.status).toBe(201);
      created.push(mdLong.body.id);

      const mdName = await mkMd("d2headingprobe-name.md", "## Should Not Show\n\nBody text for name match.");
      expect(mdName.status).toBe(201);
      created.push(mdName.body.id);

      const plain = await mkTxt("d2-plain.txt", "# Not A Heading\n\nNote mentioning d2headingprobe without heading.");
      expect(plain.status).toBe(201);
      created.push(plain.body.id);

      await resize(page!, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
      await as("root");
      await page!.go(origin);
      expect(await clickWhen(page!, `document.querySelector(".side-search")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".find-input")`)).toBe(true);
      await typeInFind("d2headingprobe");
      expect(await page!.until(`document.querySelectorAll("#find-listbox .row.option").length === 7`)).toBe(true);

      const rows = await page!.evaluate<Array<{
        title: string;
        heading: string | null;
        headingMarks: string[];
        headingHtmlTagCount: number;
        bdiDir: string | null;
        hiddenPrefix: string | null;
        hiddenSuffix: string | null;
        passage: string | null;
        passageMarks: string[];
        headingBeforePassage: boolean;
        headingAbovePassage: boolean;
        overflow: string | null;
        whiteSpace: string | null;
        textOverflow: string | null;
        truncated: boolean;
        singleLine: boolean;
        fullText: string;
      }>>(`
        [...document.querySelectorAll("#find-listbox .row.option")].map(row => {
          const h = row.querySelector(".find-heading");
          const p = row.querySelector(".find-passage");
          const bdi = h ? h.querySelector("bdi") : null;
          const hidden = h ? [...h.querySelectorAll(".visually-hidden")].map(el => el.textContent) : [];
          const cs = h ? getComputedStyle(h) : null;
          const hRect = h ? h.getBoundingClientRect() : null;
          const pRect = p ? p.getBoundingClientRect() : null;
          const lineH = cs ? (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4) : 0;
          return {
            title: row.querySelector(".row-title")?.textContent ?? "",
            heading: h ? h.textContent : null,
            headingMarks: h ? [...h.querySelectorAll("mark.mark")].map(m => m.textContent ?? "") : [],
            headingHtmlTagCount: bdi ? bdi.querySelectorAll(":not(mark)").length : 0,
            bdiDir: bdi ? bdi.getAttribute("dir") : null,
            hiddenPrefix: hidden[0] ?? null,
            hiddenSuffix: hidden[1] ?? null,
            passage: p ? p.textContent : null,
            passageMarks: p ? [...p.querySelectorAll("mark.mark")].map(m => m.textContent ?? "") : [],
            headingBeforePassage: !!(h && p && (h.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING)),
            headingAbovePassage: !!(hRect && pRect && hRect.bottom <= pRect.top + 1),
            overflow: cs ? cs.overflow : null,
            whiteSpace: cs ? cs.whiteSpace : null,
            textOverflow: cs ? cs.textOverflow : null,
            truncated: h ? h.scrollWidth > h.clientWidth : false,
            singleLine: hRect ? hRect.height <= lineH * 1.4 : false,
            fullText: row.querySelector(".row-text")?.textContent ?? "",
          };
        })
      `);

      const safeRow = rows.find(r => r.title.includes("d2-safe.md"))!;
      expect(safeRow.hiddenPrefix).toBe("in section ");
      expect(safeRow.hiddenSuffix).toBe(". ");
      expect(safeRow.heading).toContain("Safe <b>Section</b>");
      expect(safeRow.heading).toContain("‹U+202E›");
      expect(safeRow.heading).not.toContain("\u202e");
      expect(safeRow.headingMarks).toEqual(["d2headingprobe"]);
      expect(safeRow.headingHtmlTagCount).toBe(0);
      expect(safeRow.bdiDir).toBe("auto");
      expect(safeRow.passage).toBe("Finding d2headingprobe in the body.");
      expect(safeRow.passage).not.toContain("##");
      expect(safeRow.headingBeforePassage).toBe(true);
      expect(safeRow.headingAbovePassage).toBe(true);
      expect(safeRow.overflow).toBe("hidden");
      expect(safeRow.whiteSpace).toBe("nowrap");
      expect(safeRow.textOverflow).toBe("ellipsis");
      expect(safeRow.singleLine).toBe(true);
      expect(safeRow.fullText).toContain("in the text");
      expect(safeRow.fullText).toContain("in section Safe <b>Section</b> ‹U+202E›d2headingprobe. ");

      const hoRow = rows.find(r => r.title.includes("d2-headonly.md"))!;
      expect(hoRow.headingMarks).toEqual(["d2headingprobe"]);
      expect(hoRow.passage).toBe("Clean body words without the term.");
      expect(hoRow.passageMarks).toEqual([]);

      const emptyRow = rows.find(r => r.title.includes("d2-empty.md"))!;
      expect(emptyRow.headingMarks).toEqual(["d2headingprobe"]);
      expect(emptyRow.hiddenPrefix).toBe("in section ");
      expect(emptyRow.hiddenSuffix).toBeNull();
      expect(emptyRow.passage).toBeNull();

      const longRow = rows.find(r => r.title.includes("d2-long.md"))!;
      expect(longRow.truncated).toBe(true);
      expect(longRow.singleLine).toBe(true);
      expect(longRow.textOverflow).toBe("ellipsis");
      expect(longRow.passage).not.toContain("##");

      const rtlRow = rows.find(r => r.title.includes("d2-rtl.md"))!;
      expect(rtlRow.heading).toContain("مراجعة النسخ الاحتياطي الأسبوعية");
      expect(rtlRow.bdiDir).toBe("auto");
      expect(rtlRow.passage).toBe("Details about d2headingprobe recovery.");

      const nameRow = rows.find(r => r.title.includes("d2headingprobe-name.md"))!;
      expect(nameRow.heading).toBeNull();

      const plainRow = rows.find(r => r.title.includes("d2-plain.txt"))!;
      expect(plainRow.heading).toBeNull();
      expect(plainRow.fullText).not.toContain("in section ");

      await key("Escape");
    } finally {
      for (const id of created) {
        await atom!.kernel.remove(id, rootId).catch(() => {});
      }
    }
  }, 60_000);

  test("SC7, SR6, SR9: partial fallback shows Section note under In Atoms, marks name_matched, hides row counts, delays status, tests Focus, foot hint, and keeps 2-word empty", async () => {
    const rootId = (await atom!.kernel.byUrn("user/root"))!.id;
    const mkMd = (parent_id: Id | undefined, name: string, text: string) =>
      ask("POST", "/api/v1/atoms", {
        parent_id,
        doc: {
          name,
          type: "atom.file.markdown",
          content_type: "text/markdown",
          encoding: "utf-8",
          size: Buffer.byteLength(text, "utf8"),
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          text,
        },
      });
    const created: Id[] = [];
    try {
      const subRes = await ask("POST", "/api/v1/atoms", { parent_id: ids.work, doc: { name: "PartFocusSub", type: "atom.folder" } });
      expect(subRes.status).toBe(201);
      const subId = subRes.body.id as Id;
      created.push(subId);

      const hit = await mkMd(subId, "fpartbackup-runbook.md", "## Fpartoffline fpartschedule\n\nTest fpartrestore drills weekly.");
      expect(hit.status).toBe(201);
      created.push(hit.body.id);

      const nameOnly = await mkMd(ids.work, "fpartnamea-fpartnameb-fpartnamec.md", "Unrelated body text.");
      expect(nameOnly.status).toBe(201);
      created.push(nameOnly.body.id);

      const focusOutPart = await mkMd(ids.work, "fpartboth-out.md", "fpartbothalpha fpartbothbeta fpartbothgamma");
      expect(focusOutPart.status).toBe(201);
      created.push(focusOutPart.body.id);
      const focusInPart = await mkMd(subId, "fpartboth-in.md", "fpartbothalpha fpartbothbeta fpartbothgamma");
      expect(focusInPart.status).toBe(201);
      created.push(focusInPart.body.id);
      const focusFullOut = await mkMd(ids.work, "fpartfull-out.md", "fpartoffline fpartschedule fpartfullonly");
      expect(focusFullOut.status).toBe(201);
      created.push(focusFullOut.body.id);

      await resize(page!, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
      await as("root");
      await page!.go(origin);
      expect(await clickWhen(page!, `document.querySelector(".side-search")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".find-input")`)).toBe(true);

      // 2-word query with no full match stays on "Nothing matches".
      await typeInFind("fpartoffline fpartmissing");
      expect(await page!.until(`document.querySelector(".empty")?.textContent?.includes("Nothing matches")`)).toBe(true);
      expect(await page!.evaluate<boolean>(`!!document.querySelector(".section-note")`)).toBe(false);

      // 5-word query triggers partial fallback (3+ words matched).
      await typeInFind("fpartoffline fpartbackup fpartschedule fpartrestore fpartplaybook");
      expect(await page!.until(`document.querySelector("#find-group-atoms")?.parentElement?.querySelector(".section-note") != null`)).toBe(true);

      const state = await page!.evaluate<{
        noteText: string;
        noteAriaHidden: string | null;
        noteBorder: string;
        statusImmediate: string;
        titleMarks: string[];
        detailText: string;
        rowReason: string;
        firstFocused: boolean;
      }>(`(() => {
        const group = document.querySelector("#find-group-atoms").parentElement;
        const note = group.querySelector(".section-note");
        const status = document.querySelector(".find-box > p.visually-hidden[role='status']");
        const row = group.querySelector(".row.option");
        return {
          noteText: note.textContent ?? "",
          noteAriaHidden: note.getAttribute("aria-hidden"),
          noteBorder: getComputedStyle(note).borderBottomWidth,
          statusImmediate: status?.textContent ?? "",
          titleMarks: [...row.querySelectorAll(".row-title mark.mark")].map(m => m.textContent ?? ""),
          detailText: row.querySelector(".row-detail")?.textContent ?? "",
          rowReason: row.querySelector(".row-text > .visually-hidden")?.textContent ?? "",
          firstFocused: row.classList.contains("focus"),
        };
      })()`);

      expect(state.noteText).toBe("No atom found with all your words. These have some of them.");
      expect(state.noteAriaHidden).toBe("true");
      expect(state.noteBorder).toBe("0px");
      // Screen-reader status is delayed ~1 s after typing settles (empty immediately when partial paints).
      expect(state.statusImmediate).toBe("");
      expect(state.titleMarks).toEqual(["fpartbackup"]);
      expect(state.detailText).not.toMatch(/\d+ of \d+/);
      expect(state.rowReason).toContain("some words in the text");
      expect(state.firstFocused).toBe(true);

      await Bun.sleep(1150);
      expect(
        await page!.evaluate<string>(`document.querySelector(".find-box > p.visually-hidden[role='status']")?.textContent ?? ""`),
      ).toBe("No atom found with all your words. These have some of them.");

      // Name-only partial hit announces "some words in the name".
      await typeInFind("fpartnamea fpartnameb fpartnamec fpartnamemiss");
      expect(await page!.until(`document.querySelector("#find-group-atoms")?.parentElement?.querySelector(".row-text > .visually-hidden")?.textContent?.includes("some words in the name")`)).toBe(true);
      await key("Escape");

      // Foot hint says "There may be more. Try other words." when partial answer has more: true (and when empty with more: true).
      const manyPart: Id[] = [];
      for (let i = 0; i < 22; i++) {
        const m = await mkMd(ids.work, `fpartmore-${i}.md`, "fpartmorea fpartmoreb fpartmorec");
        expect(m.status).toBe(201);
        manyPart.push(m.body.id);
        created.push(m.body.id);
      }
      expect(await clickWhen(page!, `document.querySelector(".side-search")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".find-input")`)).toBe(true);
      await typeInFind("fpartmorea fpartmoreb fpartmorec fpartmoremiss");
      expect(
        await page!.until(`document.querySelector(".find-hint[role='status']")?.textContent?.includes("There may be more. Try other words.")`),
      ).toBe(true);
      await key("Escape");

      // Focus (first_in): note shown ONCE under the first atom group when both parts are partial; NO note when either part finds a full match.
      await page!.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(subId)}, ${JSON.stringify(rootId)}]))`);
      await page!.go(`${origin}/atoms/${subId}`);
      expect(await page!.until(`document.querySelector(".shell.wide") != null`)).toBe(true);
      await pressFindKey(page!);
      expect(await page!.until(`document.querySelector(".find-input")`)).toBe(true);

      await typeInFind("fpartbothalpha fpartbothbeta fpartbothgamma fpartbothmiss");
      expect(await page!.until(`document.querySelectorAll(".section-note").length === 1`)).toBe(true);
      const focusPartGroups = await page!.evaluate<{ noteCount: number; insideHasNote: boolean; outsideHasNote: boolean }>(`(() => {
        const notes = document.querySelectorAll(".section-note");
        const inSec = document.querySelector("#find-group-inside")?.parentElement;
        const outSec = document.querySelector("#find-group-outside")?.parentElement;
        return {
          noteCount: notes.length,
          insideHasNote: !!inSec?.querySelector(".section-note"),
          outsideHasNote: !!outSec?.querySelector(".section-note"),
        };
      })()`);
      expect(focusPartGroups).toEqual({ noteCount: 1, insideHasNote: true, outsideHasNote: false });

      // Full match outside suppresses partial inside and shows zero section notes.
      await typeInFind("fpartoffline fpartschedule fpartfullonly");
      expect(await page!.until(`document.querySelectorAll(".row.option").length === 1 && document.querySelector(".row.option")?.textContent?.includes("fpartfull-out.md")`)).toBe(true);
      expect(await page!.evaluate<number>(`document.querySelectorAll(".section-note").length`)).toBe(0);

      await key("Escape");
      await page!.evaluate(`sessionStorage.removeItem("atom.focus")`);
    } finally {
      for (const id of created) {
        await atom!.kernel.remove(id, rootId).catch(() => {});
      }
    }
  }, 60_000);
});

// Part 5a (#297): Atoms views — Explorer, Columns, List, Tiles, Open surface, Phone List & PhoneRead.
// Covers shared light-list store (`?fields=light`), per-user prefs persistence (`atoms_view`,
// `atoms_order`, Phone never writing `atoms_view`), 1,000+ row virtualization & ARIA, sorting up to
// 1,000 + fallback sentence, cross-folder tree & Prev/Next, draft marks, watch-while-live resilience,
// remote delete while editing, and 200-Markdown fast-walk 60 ms debounce & latency.

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { Id } from "../../contract/model";
import { TOO_MANY_SORT_SENTENCE } from "../shell/words";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize, shellReady, showPasswordSignIn, untilLaidOut, type Page } from "./testing/chrome";
import { installShellGlobals } from "./testing/shell-globals";

const chrome = chromeOf();
requireChromeInCi(chrome, "Part 5a: CI has no Chrome to check the Atoms views with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own part5a password" };

let atom: Started | undefined;
let page: Page | undefined;
let origin = "";
let adminCookie = "";
let adminGuard = "";
let adminId!: Id;
let rootDir!: Id;
const ids: Record<string, Id> = {};

async function adminAsk(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, origin, cookie: adminCookie };
  if (method !== "GET") headers["x-atom-guard"] = adminGuard;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

async function setViewport(
  width: number,
  height: number,
  { touch = false }: { touch?: boolean } = {},
): Promise<void> {
  await page!.send("Emulation.setTouchEmulationEnabled", touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  await page!.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  });
  await resize(
    page!,
    { width, height, mobile: touch },
    shellReady(height),
  );
}

async function signIn(): Promise<void> {
  await page!.go(`${origin}/`);
  expect(await page!.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
  if (await page!.evaluate<boolean>(`!!document.querySelector(".home-title")`)) return;
  await showPasswordSignIn(page!);
  await page!.evaluate(`(() => {
    const inputs = [...document.querySelectorAll(".sign-in input")];
    const set = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set(inputs[0], ${JSON.stringify(ADMIN.name)});
    set(inputs[1], ${JSON.stringify(ADMIN.password)});
    document.querySelector(".sign-in form").requestSubmit();
  })()`);
  expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);
}

async function key(name: string, code: string, keyCode: number): Promise<void> {
  if (name === "Enter") {
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code, windowsVirtualKeyCode: keyCode, text: "\r", unmodifiedText: "\r" });
  } else {
    await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code, windowsVirtualKeyCode: keyCode });
  }
  await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: keyCode });
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    watch: { batchMs: 30, lookMs: 200 },
  });
  origin = `http://localhost:${atom.port}`;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
  const setup = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code, ...ADMIN }),
  });
  expect(setup.status).toBe(201);
  adminCookie = setup.headers.getSetCookie().map(line => line.split(";")[0]!).join("; ");
  adminGuard = ((await setup.json()) as { guard: string }).guard;
  const meRes = await adminAsk("GET", "/api/v1/me");
  adminId = meRes.body.user.id;
  rootDir = meRes.body.directory;

  const k = atom.kernel;
  // Seed workspace folders & files under My Atoms.
  ids.notes = (await k.create({ parent_id: rootDir, doc: { name: "Notes", type: "atom.folder" } })).id;
  ids.sub = (await k.create({ parent_id: ids.notes, doc: { name: "Subfolder", type: "atom.folder" } })).id;
  ids.md1 = (
    await k.create({
      parent_id: ids.notes,
      doc: { name: "alpha.md", type: "atom.file.markdown", text: "# Alpha Heading\n\nAlpha body text." },
    })
  ).id;
  ids.md2 = (
    await k.create({
      parent_id: ids.notes,
      doc: { name: "beta.md", type: "atom.file.markdown", text: "# Beta Heading\n\nBeta body text." },
    })
  ).id;
  ids.subMd = (
    await k.create({
      parent_id: ids.sub,
      doc: { name: "nested.md", type: "atom.file.markdown", text: "# Nested Note\n\nInside subfolder." },
    })
  ).id;
  ids.custom = (
    await k.create({
      parent_id: ids.notes,
      doc: { name: "mystery.bin", type: "atom.custom", tag: "v1" },
    })
  ).id;
  ids.editTarget = (
    await k.create({
      parent_id: ids.notes,
      doc: { name: "draft-note.md", type: "atom.file.markdown", text: "Original content." },
    })
  ).id;

  // Seed a 120-item multi-page sortable folder (with distinct kinds & strictly newer timestamp on `zzz-newest.md`).
  ids.sortable = (await k.create({ parent_id: rootDir, doc: { name: "Sortable", type: "atom.folder" } })).id;
  await k.transaction(async tx => {
    for (let i = 0; i < 118; i++) {
      const name = `item-${String(i).padStart(3, "0")}.md`;
      await tx.create({
        parent_id: ids.sortable!,
        doc: { name, type: i % 10 === 0 ? "atom.folder" : "atom.file.markdown", ...(i % 10 === 0 ? {} : { text: `Doc ${i}` }) },
      });
    }
  });
  setSystemTime(new Date(Date.now() + 60_000));
  try {
    ids.newest = (
      await k.create({
        parent_id: ids.sortable!,
        doc: { name: "zzz-newest.md", type: "atom.file.markdown", text: "Very newest" },
      })
    ).id;
  } finally {
    setSystemTime();
  }

  // Seed a 1,005-item folder to verify virtualization, ARIA, and > 1,000 sort fallback.
  ids.huge = (await k.create({ parent_id: rootDir, doc: { name: "Huge", type: "atom.folder" } })).id;
  await k.transaction(async tx => {
    for (let i = 0; i < 1005; i++) {
      await tx.create({
        parent_id: ids.huge!,
        doc: { name: `row-${String(i).padStart(4, "0")}.txt`, type: "atom.file.text", text: `line ${i}` },
      });
    }
  });

  // Seed a 200-Markdown-atom folder for fast-walk debounce & p95 latency verification.
  ids.walk = (await k.create({ parent_id: rootDir, doc: { name: "Walk200", type: "atom.folder" } })).id;
  await k.transaction(async tx => {
    for (let i = 0; i < 200; i++) {
      await tx.create({
        parent_id: ids.walk!,
        doc: { name: `md-${String(i).padStart(3, "0")}.md`, type: "atom.file.markdown", text: `# Note ${i}\n\nwalk-body-${String(i).padStart(3, "0")}` },
      });
    }
  });

  page = await openChrome(chrome);
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await setViewport(1280, 800);
  await signIn();
}, 90_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("Atoms Part 5a views (Explorer, Columns, List, Tiles, Open, Phone)", () => {
  test("shared state across all 4 views, prefs persistence, zero doc fetches on list endpoints, ⓘ alignment, List auto-open panel, and Phone never writes atoms_view", async () => {
    await setViewport(1280, 800);
    await page!.go(`${origin}/`);
    expect(await page!.until(`document.querySelector(".home-title")`)).toBe(true);

    // Instrument fetch before entering Atoms so we verify ?fields=light and 0 full-atom GETs for list views.
    await page!.evaluate(`(() => {
      window.__calls = [];
      const orig = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        const method = init?.method || "GET";
        const body = typeof init?.body === "string" ? init.body : null;
        window.__calls.push({ method, url, body });
        return orig(input, init);
      };
    })()`);

    // Enter Atoms via sidebar -> lands in Explorer by default with system roots hidden (FL2).
    await page!.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent.includes("Atoms")).click()`);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null && document.querySelectorAll('[role="treeitem"]').length >= 4`)).toBe(true);
    const treeNames = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].map(e => e.textContent.trim())`);
    expect(treeNames).toContain("Notes");
    expect(treeNames).not.toContain("system");
    expect(treeNames).not.toContain("gateway");

    // Verify all /children calls used ?fields=light and ZERO non-chosen list children had their full doc fetched.
    const callsAfterExplorer = await page!.evaluate<Array<{ method: string; url: string }>>(`window.__calls`);
    const childCalls = callsAfterExplorer.filter(c => c.url.includes("/children"));
    expect(childCalls.length).toBeGreaterThanOrEqual(1);
    for (const c of childCalls) expect(c.url).toContain("fields=light");
    const nonChosenChildren = [ids.notes, ids.sortable, ids.walk, ids.md1, ids.md2].filter(Boolean);
    const fetchedNonChosen = callsAfterExplorer.filter(
      c => c.method === "GET" && nonChosenChildren.some(id => c.url.endsWith(`/api/v1/atoms/${id}`)),
    );
    expect(fetchedNonChosen).toEqual([]);

    // Wait for `+ New` permission check to settle so top bar width is steady across all 4 views, then measure ⓘ position.
    expect(await page!.until(`document.querySelector('.top-bar button[aria-label="New"]') !== null`)).toBe(true);
    expect(await untilLaidOut(page!, '.top-bar button[aria-label="About"]')).toBe(true);
    const infoLeft = () => page!.evaluate<number>(`Math.round(document.querySelector('.top-bar button[aria-label="About"]').getBoundingClientRect().left)`);
    const leftExplorer = await infoLeft();

    // Switch to List -> Tiles -> Columns -> verify ⓘ stays at the exact same pixel and Columns toggles panel with ⓘ.
    for (const viewId of ["list", "tiles", "columns"] as const) {
      expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="${viewId}"]')`)).toBe(true);
      const sel = viewId === "list" ? ".atoms-list-pane" : viewId === "tiles" ? ".atoms-tiles-pane" : ".atoms-columns";
      expect(await untilLaidOut(page!, sel)).toBe(true);
      expect(Math.abs((await infoLeft()) - leftExplorer)).toBeLessThanOrEqual(1);
    }

    // In Columns: ⓘ toggles the right inspector panel off and back on.
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".inspector-pane")`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="About"]').click()`);
    expect(await page!.until(`!document.querySelector(".inspector-pane")`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="About"]').click()`);
    expect(await page!.until(`!!document.querySelector(".inspector-pane")`)).toBe(true);

    // Switch to List at wide viewport (1440×900 -> pane >= 1,100px): Information panel auto-opens, and explicit close persists for session.
    await setViewport(1440, 900);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-list-pane") !== null && document.querySelector(".atoms-info-pane") !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="About"]').click()`);
    expect(await page!.until(`!document.querySelector(".atoms-info-pane")`)).toBe(true);
    // Switching Tiles -> List respects explicit close for this session.
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-list-pane") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".atoms-info-pane")`)).toBe(true);

    // Persist `atoms_view: "tiles"` across reload.
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null`)).toBe(true);
    expect(await page!.until(`window.__calls.some(c => c.method === "PUT" && c.url.includes("/api/v1/me/prefs") && (c.body || "").includes('"atoms_view":"tiles"'))`)).toBe(true);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null`)).toBe(true);

    // Resize to Phone (390×844): always shows Phone list and NEVER sends `atoms_view` to /api/v1/me/prefs.
    await page!.evaluate(`window.__phonePrefsPuts = []; const orig = window.fetch.bind(window); window.fetch = (u, i) => { if ((i?.method || "GET") === "PUT" && String(u).includes("/api/v1/me/prefs")) window.__phonePrefsPuts.push(i?.body || ""); return orig(u, i); };`);
    await setViewport(390, 844, { touch: true });
    expect(await page!.until(`document.querySelector(".atoms-phone-list") !== null`)).toBe(true);
    await nextFrames(page!, 4);
    const phonePuts = await page!.evaluate<string[]>(`window.__phonePrefsPuts`);
    expect(phonePuts.some(b => b.includes("atoms_view"))).toBe(false);

    // Returning to desktop restores persisted `tiles`, then switch back to `explorer` for next tests.
    await setViewport(1280, 800);
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
  }, 45_000);

  test("Explorer tree toggle, direct file link Open surface, cross-folder Prev/Next, reload keeps choice, no-app info, draft marks, Tablet split & PhoneRead", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

    // 1. Direct file link `/atoms/<md1>` opens straight into Open surface (tree hidden, Back returns to folder).
    await page!.go(`${origin}/atoms/${ids.md1}`);
    expect(await page!.until(`document.querySelector(".open-surface") !== null && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".explorer-tree-pane")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".explorer-back").click()`);
    expect(await page!.until(`location.pathname === "/atoms/${ids.notes}" && document.querySelector(".atoms-explorer") !== null && !document.querySelector(".open-surface")`)).toBe(true);

    // 2. Clicking a folder in Explorer chooses it (shows info panel at right with no duplicate heading) AND toggles open/closed.
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Subfolder")`)).toBe(true);
    const histBefore = await page!.evaluate<number>(`history.length`);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Subfolder").click()`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "nested.md")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "Subfolder" && document.querySelector(".explorer-info-wrap .inspector") !== null`)).toBe(true);
    // No duplicate heading in folder info panel when explorer-bar already displays the title.
    expect(await page!.evaluate<boolean>(`!document.querySelector(".explorer-info-wrap .inspector-name")`)).toBe(true);

    // 3. Selecting `nested.md` inside `Subfolder` updates URL via replaceState (no extra history step), so reload restores it!
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "nested.md").click()`);
    expect(await page!.until(`location.pathname === "/atoms/${ids.sub}" && document.querySelector(".explorer-title")?.textContent?.trim() === "nested.md" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    expect(await page!.evaluate<number>(`history.length`)).toBe(histBefore);
    await page!.reload();
    expect(await page!.until(`location.pathname === "/atoms/${ids.sub}" && document.querySelector(".explorer-title")?.textContent?.trim() === "nested.md" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);

    // 4. Prev/Next across folders updates crumbs and `way` cleanly.
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Subfolder")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Subfolder").click()`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "nested.md")`)).toBe(true);
    await page!.evaluate(`document.querySelector('.explorer-bar button[aria-label="Next"]').click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "nested.md" && (document.querySelector(".crumbs")?.textContent ?? "").includes("Subfolder")`)).toBe(true);

    // 5. No-app atom (`mystery.bin`) shows Information panel + "No app opens this type." + closed "More" + "Show source" last.
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "mystery.bin").click()`);
    expect(await page!.until(`document.querySelector(".explorer-info-wrap")?.textContent?.includes("No app opens this type.")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`![...document.querySelectorAll(".inspector dt")].some(d => d.textContent === "Revision")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".inspector .inspector-more-part button").click()`);
    expect(await page!.until(`[...document.querySelectorAll(".inspector .fields.info-more dt")].some(d => d.textContent === "Revision")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".inspector .source-part button")`)).toBe(true);

    // 6. Edit a Markdown file, leave unsaved draft by moving on in tree -> asks nothing, marks "Draft", returning shows `.draft-bar` with "Continue".
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "draft-note.md").click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "draft-note.md" && [...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Edit")`)).toBe(true);
    // Write a draft via API (same endpoint the editor uses) to test Draft mark + `.draft-bar` deterministically.
    expect((await adminAsk("PUT", `/api/v1/atoms/${ids.editTarget}/draft`, { text: "Unsaved draft body", revision: 1, base: null })).status).toBe(200);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "alpha.md").click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "alpha.md"`)).toBe(true);
    await page!.reload();
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "draft-note.md" && r.querySelector(".tree-draft")?.textContent === "Draft")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".draft-bar .draft-bar-text")?.textContent === "You have a draft that is not saved" && document.querySelector(".draft-bar .draft-bar-action")?.textContent === "Continue"`)).toBe(true);
    // Clean up draft so later tests start fresh.
    await adminAsk("DELETE", `/api/v1/atoms/${ids.editTarget}/draft`);

    // 7. Tablet (820×1180, touch): Explorer splits cleanly & touch rail shows visible place labels under icons.
    await setViewport(820, 1180, { touch: true });
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null && document.querySelector(".explorer-tree-pane") !== null && document.querySelector(".side-bar.rail") !== null`)).toBe(true);
    expect(
      await page!.evaluate<boolean>(
        `[...document.querySelectorAll(".side-bar.rail .side-place .side-place-label")].filter(el => getComputedStyle(el).display !== "none" && getComputedStyle(el).opacity !== "0" && el.getBoundingClientRect().height > 0).length >= 4`,
      ),
    ).toBe(true);

    // 8. Phone (390×844, touch): PhoneRead with < Prev | Edit | Next > bottom bar, which hides in edit mode.
    await setViewport(390, 844, { touch: true });
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-name")].some(e => e.textContent.trim() === "alpha.md")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".atoms-phone-list .phone-atom-row")].find(r => r.querySelector(".phone-atom-name")?.textContent?.trim() === "alpha.md").click()`);
    expect(await clickWhen(page!, `document.querySelector(".phone-read-bar") !== null ? document.querySelector(".phone-edit-pill") : null`)).toBe(true);
    expect(await page!.until(`!document.querySelector(".phone-read-bar") && [...document.querySelectorAll(".phone-read .top-bar button")].some(b => b.textContent?.trim() === "Done")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".phone-read .top-bar button")].find(b => b.textContent?.trim() === "Done").click()`);
    expect(await page!.until(`document.querySelector(".phone-read-bar") !== null`)).toBe(true);
    await setViewport(1280, 800);
  }, 60_000);

  test("multi-page sorting (Name desc, Changed newest first, Kind), 1,005-item virtualization & ARIA, and > 1,000 sort fallback clears on Name asc", async () => {
    await setViewport(1280, 800);
    await page!.go(`${origin}/atoms/${ids.sortable}`);
    // Switch to List view to inspect columns & sort headers.
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-list-grid") !== null && document.querySelectorAll(".atoms-list-row").length >= 10`)).toBe(true);

    // Name descending on 119-item multi-page folder must fetch page 2 and show `zzz-newest.md` first!
    await page!.evaluate(`[...document.querySelectorAll(".list-col-btn")].find(b => b.textContent?.startsWith("Name")).click()`);
    expect(await page!.until(`document.querySelector(".atoms-list-row .list-name-text")?.textContent?.trim() === "zzz-newest.md"`)).toBe(true);

    // Changed (newest first): `zzz-newest.md` (created last) appears first, and order persists across reload.
    await page!.evaluate(`[...document.querySelectorAll(".list-col-btn")].find(b => b.textContent?.startsWith("Changed")).click()`);
    expect(await page!.until(`document.querySelector(".atoms-list-row .list-name-text")?.textContent?.trim() === "zzz-newest.md"`)).toBe(true);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".atoms-list-row .list-name-text")?.textContent?.trim() === "zzz-newest.md"`)).toBe(true);

    // Kind ascending: folders appear before Markdown files.
    await page!.evaluate(`[...document.querySelectorAll(".list-col-btn")].find(b => b.textContent?.startsWith("Kind")).click()`);
    expect(await page!.until(`document.querySelector(".atoms-list-row .col-kind")?.textContent?.trim() === "Folder"`)).toBe(true);

    // Navigate to 1,005-item folder (`Huge`) while ordered by Kind -> shows fallback sentence & orders by Name!
    await page!.go(`${origin}/atoms/${ids.huge}`);
    expect(await page!.until(`(document.querySelector(".banner.info")?.textContent ?? "").includes(${JSON.stringify(TOO_MANY_SORT_SENTENCE)})`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-list-row .list-name-text")?.textContent?.trim() === "row-0000.txt"`)).toBe(true);

    // Virtualization + exact ARIA grid semantics: DOM has < 80 mounted rows even with 1,000+ items.
    const gridStats = await page!.evaluate<{ count: number; role: string | null; rowCount: string | null; firstIdx: string | null }>(`(() => {
      const g = document.querySelector(".atoms-list-grid");
      const rows = g.querySelectorAll('[role="row"].atoms-list-row');
      return { count: rows.length, role: g.getAttribute("role"), rowCount: g.getAttribute("aria-rowcount"), firstIdx: rows[0]?.getAttribute("aria-rowindex") ?? null };
    })()`);
    expect(gridStats.role).toBe("grid");
    expect(gridStats.count).toBeLessThan(80);
    expect(gridStats.count).toBeGreaterThanOrEqual(15);
    expect(gridStats.firstIdx).toBe("2");

    // Returning order to Name ascending immediately clears TOO_MANY_SORT_SENTENCE!
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="More"]').click()`);
    expect(await page!.until(`[...document.querySelectorAll("dialog .row-title")].some(t => t.textContent?.includes("Order by Name"))`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll("dialog .row")].find(r => r.textContent?.includes("Order by Name")).click()`);
    expect(await page!.until(`!(document.querySelector(".banner.info")?.textContent ?? "").includes(${JSON.stringify(TOO_MANY_SORT_SENTENCE)})`)).toBe(true);

    // Switch to Explorer on 1,005-item folder: verify virtualized tree (< 80 treeitems) & aria-setsize="-1" while paginated.
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await page!.until(`document.querySelectorAll('[role="treeitem"]').length >= 15`)).toBe(true);
    const treeStats = await page!.evaluate<{ count: number; setSize: string | null; level: string | null; pos: string | null }>(`(() => {
      const rows = [...document.querySelectorAll('[role="treeitem"]')];
      const first = rows.find(r => r.querySelector(".tree-name")?.textContent?.trim() === "row-0000.txt");
      return { count: rows.length, setSize: first?.getAttribute("aria-setsize") ?? null, level: first?.getAttribute("aria-level") ?? null, pos: first?.getAttribute("aria-posinset") ?? null };
    })()`);
    expect(treeStats.count).toBeLessThan(80);
    expect(treeStats.setSize).toBe("-1");
    expect(treeStats.level).not.toBeNull();
    expect(treeStats.pos).toBe("1");

    // Expanding a child folder in Explorer while ordered by Changed must NOT unmount the tree.
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "changed", dir: "desc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Subfolder")`)).toBe(true);
    await page!.evaluate(`window.__treeEl = document.querySelector('[role="tree"]')`);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Subfolder").click()`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "nested.md")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('[role="tree"]') === window.__treeEl`)).toBe(true);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
  }, 60_000);

  test("watch while live: scrolled far down preserves choice & scroll; remote delete moves choice to neighbour; remote delete while editing keeps edit frame + warning banner; local delete moves choice to neighbour", async () => {
    await setViewport(1280, 800);

    // 1. Live update while scrolled past page 5 in Huge folder does NOT move choice or jump scroll.
    await page!.go(`${origin}/atoms/${ids.huge}`);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-list-grid") !== null && document.querySelectorAll(".atoms-list-row").length >= 15`)).toBe(true);
    // Load 6 pages (600 items) by scrolling down repeatedly, reading live row height (36 px fine / 44 px coarse Linux CI).
    const rowH = await page!.evaluate<number>(`document.querySelector(".atoms-list-row")?.getBoundingClientRect().height || 44`);
    for (let step = 0; step < 12; step++) {
      const prevH = await page!.evaluate<number>(`document.querySelector(".atoms-list-grid").scrollHeight`);
      await page!.evaluate(`(() => { const g = document.querySelector(".atoms-list-grid"); g.scrollTop = g.scrollHeight; })()`);
      if (prevH >= Math.ceil(580 * rowH)) break;
      await page!.until(`document.querySelector(".atoms-list-grid").scrollHeight > ${prevH}`);
      if (await page!.evaluate<boolean>(`document.querySelector(".atoms-list-grid").scrollHeight >= ${Math.ceil(580 * rowH)}`)) break;
    }
    await page!.evaluate(`document.querySelector(".atoms-list-grid").scrollTop = ${Math.round(550 * rowH)}`);
    expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row .list-name-text")].some(e => e.textContent?.trim() === "row-0550.txt")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".atoms-list-row")].find(r => r.querySelector(".list-name-text")?.textContent?.trim() === "row-0550.txt").click()`);
    const beforeScroll = await page!.evaluate<number>(`document.querySelector(".atoms-list-grid").scrollTop`);
    expect(beforeScroll).toBeGreaterThan(5000);

    // Trigger live update by creating a new sibling atom at the top of Huge.
    await page!.evaluate(`(() => {
      window.__hugeOrigFetch = window.fetch.bind(window);
      window.__hugeReadsInFlight = 0;
      window.__hugeReadsDone = 0;
      window.fetch = (...args) => {
        const u = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0]?.url ?? "";
        const track = u.includes(${JSON.stringify(`/atoms/${ids.huge}/`)});
        if (track) window.__hugeReadsInFlight++;
        return window.__hugeOrigFetch(...args).finally(() => {
          if (track) {
            window.__hugeReadsInFlight = Math.max(0, window.__hugeReadsInFlight - 1);
            window.__hugeReadsDone++;
          }
        });
      };
    })()`);
    const resBeforeLive = await page!.evaluate<number>(`performance.getEntriesByType("resource").length`);
    const liveAdded = (
      await adminAsk("POST", "/api/v1/atoms", { parent_id: ids.huge, doc: { name: "aaa-live-ping.txt", type: "atom.file.text", text: "ping" } })
    ).body.id as Id;
    try {
      expect(
        await page!.until(
          `window.__hugeReadsDone >= 1 && window.__hugeReadsInFlight === 0 && performance.getEntriesByType("resource").slice(${resBeforeLive}).some(e => e.name.includes(${JSON.stringify(`/atoms/${ids.huge}/`)}) && e.responseEnd > 0)`,
        ),
      ).toBe(true);
      // timer-wait: confirm WS live refresh does not move choice or jump scroll past page 5
      await Bun.sleep(200);
      expect(await page!.until(`window.__hugeReadsInFlight === 0`)).toBe(true);
      const afterLive = await page!.evaluate<{ scroll: number; selected: string | null }>(`({
        scroll: document.querySelector(".atoms-list-grid").scrollTop,
        selected: document.querySelector(".atoms-list-row.selected .list-name-text")?.textContent?.trim() ?? null,
      })`);
      expect(Math.abs(afterLive.scroll - beforeScroll)).toBeLessThan(120);
      expect(afterLive.selected).toBe("row-0550.txt");
    } finally {
      await page!.evaluate(`if (window.__hugeOrigFetch) { window.fetch = window.__hugeOrigFetch; delete window.__hugeOrigFetch; }`).catch(() => {});
      await adminAsk("DELETE", `/api/v1/atoms/${liveAdded}`);
    }

    // 2. Remote delete of chosen atom in Explorer moves choice cleanly to surviving neighbour.
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    const victim1 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: ids.notes, doc: { name: "aaa-victim.md", type: "atom.file.markdown", text: "bye" } })).body.id as Id;
    const watchesBefore = atom!.watch.watchCount;
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-victim.md")`)).toBe(true);
    // Wait for the new page's WS watch handshake before remote mutations.
    const watchDeadline = Date.now() + 5000;
    while (atom!.watch.watchCount < watchesBefore + 1 && Date.now() < watchDeadline) {
      // timer-wait: wait for WS watch handshake on the opened folder
      await Bun.sleep(25);
    }
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-victim.md").click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "aaa-victim.md"`)).toBe(true);
    expect((await adminAsk("DELETE", `/api/v1/atoms/${victim1}`)).status).toBe(200);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() !== "aaa-victim.md" && document.querySelector('[role="treeitem"].selected') !== null`)).toBe(true);

    // 3. Remote delete while actively EDITING keeps edit frame open + shows warning banner (never discards typed text!).
    const editVictim = (await adminAsk("POST", "/api/v1/atoms", { parent_id: ids.notes, doc: { name: "aaa-edit-victim.md", type: "atom.file.markdown", text: "keep this text" } })).body.id as Id;
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-edit-victim.md")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-edit-victim.md").click()`);
    expect(await clickWhen(page!, `document.querySelector(".explorer-title")?.textContent?.trim() === "aaa-edit-victim.md" ? [...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit") : null`)).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Done") && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    expect((await adminAsk("DELETE", `/api/v1/atoms/${editVictim}`)).status).toBe(200);
    expect(await page!.until(`(document.querySelector(".banner.failure")?.textContent ?? "").includes("This file was deleted. Copy your text before leaving.") && document.querySelector("iframe.app-frame") !== null`)).toBe(true);

    // 4. Local Move to Bin via Inspector moves choice to surviving neighbour and shows Undo toast.
    const localVictim = (await adminAsk("POST", "/api/v1/atoms", { parent_id: ids.notes, doc: { name: "aaa-local-victim.md", type: "atom.file.markdown", text: "local" } })).body.id as Id;
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-local-victim.md")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-local-victim.md").click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "aaa-local-victim.md"`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="About"]').click()`);
    expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-info-pane .row.action")].find(r => r.textContent?.trim() === "Move to Bin")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".bin-toast .bin-toast-undo") !== null && document.querySelector(".explorer-title")?.textContent?.trim() !== "aaa-local-victim.md" && document.querySelector('[role="treeitem"].selected') !== null`)).toBe(true);
    expect(await atom!.kernel.get(localVictim)).toBeNull();
  }, 60_000);

  test("fast walk over 200 Markdown atoms: 60 ms rest debounce prevents /open flooding, and rested switching stays fast", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.walk}`);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null && [...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "md-000.md")`)).toBe(true);

    // Count POST /api/v1/apps/.../open requests during a rapid 40-step ArrowDown hold (15 ms spacing < 60 ms debounce).
    await page!.evaluate(`(() => {
      window.__openCount = 0;
      const orig = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if ((init?.method || "GET") === "POST" && url.includes("/api/v1/apps/") && url.endsWith("/open")) {
          window.__openCount++;
        }
        return orig(input, init);
      };
    })()`);

    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "md-000.md").click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "md-000.md" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    await page!.evaluate(`window.__openCount = 0; document.querySelector('[role="treeitem"].selected').focus();`);

    const walkTimes = await page!.evaluate<number[]>(`(async () => {
      const times = [];
      const onKey = e => { if (e.key === "ArrowDown") times.push(performance.now()); };
      window.addEventListener("keydown", onKey, true);
      try {
        for (let i = 1; i <= 40; i++) {
          const want = "md-" + String(i).padStart(3, "0") + ".md";
          const target = document.activeElement;
          target?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", keyCode: 40, bubbles: true, cancelable: true }));
          const deadline = performance.now() + 5000;
          while (document.activeElement?.querySelector?.(".tree-name")?.textContent?.trim() !== want) {
            if (performance.now() >= deadline) {
              throw new Error("walk step timed out waiting for focus on " + want + " (active: " + (document.activeElement?.querySelector?.(".tree-name")?.textContent?.trim() ?? document.activeElement?.tagName ?? "null") + ")");
            }
            await new Promise(r => requestAnimationFrame(r));
          }
        }
      } finally {
        window.removeEventListener("keydown", onKey, true);
      }
      return times;
    })()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "md-040.md"`)).toBe(true);
    expect(await page!.until(`window.__openCount >= 1 && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    // timer-wait: confirm 60 ms rest debounce does not fire extra opens after md-040.md settles
    await Bun.sleep(150);
    const burstOpens = await page!.evaluate<number>(`window.__openCount`);
    expect(walkTimes.length).toBe(40);
    const gaps = walkTimes.slice(1).map((t, k) => t - walkTimes[k]!);
    const slowGaps = gaps.filter(g => g >= 60).length;
    const fastGaps = gaps.filter(g => g < 60).length;
    expect(fastGaps, "machine was too slow to prove 60 ms open debounce (< half of 39 gaps were under 60 ms)").toBeGreaterThanOrEqual(Math.ceil(gaps.length / 2));
    // Each gap >= 60 ms may legitimately trigger one /open, plus the final resting atom.
    expect(burstOpens).toBeGreaterThanOrEqual(1);
    expect(burstOpens).toBeLessThanOrEqual(slowGaps + 1);

    // Measure rested open-to-frame-ready latency across 15 sequential steps on 200-Markdown folder.
    const samples: number[] = [];
    for (let i = 41; i <= 55; i++) {
      const targetName = `md-${String(i).padStart(3, "0")}.md`;
      const beforeOpens = await page!.evaluate<number>(`window.__openCount`);
      const prevSrc = await page!.evaluate<string>(`document.querySelector("iframe.app-frame")?.src ?? ""`);
      const t0 = performance.now();
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === ${JSON.stringify(targetName)} && window.__openCount > ${beforeOpens} && document.querySelector("iframe.app-frame") !== null && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(prevSrc)}`)).toBe(true);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))]!;
    // Includes 60 ms rest debounce + /open round-trip + frame mount; must stay well under 400 ms even under load.
    expect(p95).toBeLessThan(400);
  }, 60_000);

  test("mid-tree pagination: ArrowDown in a 200-item folder followed by sibling folders loads page 2 and lands on item 100 without skipping", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    const midHost = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "MidTreeHost", type: "atom.folder" } })).body.id as Id;
    const midFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: midHost, doc: { name: "Alpha200", type: "atom.folder" } })).body.id as Id;
    const afterFolder1 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: midHost, doc: { name: "BetaSibling", type: "atom.folder" } })).body.id as Id;
    const afterFolder2 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: midHost, doc: { name: "GammaSibling", type: "atom.folder" } })).body.id as Id;
    await atom!.kernel.transaction(async tx => {
      for (let i = 0; i < 120; i++) {
        await tx.create(
          { parent_id: midFolder, doc: { name: `n${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: `file ${i}` } },
          adminId,
        );
      }
      await tx.create({ parent_id: afterFolder1, doc: { name: "after-1.txt", type: "atom.file.text", text: "1" } }, adminId);
      await tx.create({ parent_id: afterFolder2, doc: { name: "after-2.txt", type: "atom.file.text", text: "2" } }, adminId);
    });

    await page!.go(`${origin}/atoms/${midHost}`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Alpha200")`)).toBe(true);
    // Expand Alpha200 (which has sibling folders BetaSibling and GammaSibling right after it).
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Alpha200").click()`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "n000.txt")`)).toBe(true);

    // Jump to n098.txt via scroll + click (using live row height for macOS 30px and Linux 44px), then press ArrowDown twice across the page-1 boundary ("more" row).
    const treeRowH = await page!.evaluate<number>(`document.querySelector('[role="treeitem"]')?.getBoundingClientRect().height || 44`);
    await page!.evaluate(`(() => {
      const t = document.querySelector(".explorer-tree");
      t.scrollTop = ${Math.round(92 * treeRowH)};
    })()`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "n098.txt")`)).toBe(true);
    await page!.evaluate(`(() => {
      const row = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "n098.txt");
      row.click();
      row.focus();
    })()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "n098.txt"`)).toBe(true);
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "n099.txt"`)).toBe(true);
    await key("ArrowDown", "ArrowDown", 40);
    // Must load page 2 and land directly on n100.txt — never jump over n100..n119 onto BetaSibling!
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "n100.txt"`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.querySelector?.(".tree-name")?.textContent?.trim() === "n100.txt"`);
  }, 60_000);

  test("live reading reload: auto-swaps via spare frame within 10 s (throttled to <= 1 per 2 s); after frame interaction shows 'This file has changed' + 'Show'; never swaps while editing", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

    const evalInAppFrame = async <T>(expression: string): Promise<T> => {
      const shownSrc = await page!.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
      if (!shownSrc) throw new Error("No shown sandboxed app iframe found");
      const { targetInfos } = (await page!.send("Target.getTargets")) as { targetInfos: Array<{ targetId: string; type: string; url: string }> };
      const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
      if (iframeTarget) {
        const { sessionId } = (await page!.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as { sessionId: string };
        try {
          const res = (await page!.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)) as { result?: { value: T } };
          return res.result!.value;
        } finally {
          await page!.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        }
      }
      const tree = (await page!.send("Page.getFrameTree")) as { frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> } };
      const appFrame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
      if (!appFrame) throw new Error("No sandboxed app iframe found");
      const world = (await page!.send("Page.createIsolatedWorld", { frameId: appFrame.frame.id, worldName: "test-probe", grantUniveralAccess: false })) as { executionContextId: number };
      const res = (await page!.send("Runtime.evaluate", { contextId: world.executionContextId, expression, returnByValue: true, awaitPromise: true })) as { result?: { value: T } };
      return res.result!.value;
    };
    const untilInAppFrame = async (pred: string, timeoutMs = 6000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          if (await evalInAppFrame<boolean>(`Boolean(${pred})`)) return true;
        } catch {}
        // timer-wait: poll sandboxed iframe DOM for updated content after live swap
        await Bun.sleep(40);
      }
      return false;
    };

    const liveFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: ids.notes, doc: { name: "aaa-live-read.txt", type: "atom.file.text", text: "version one" } })).body.id as Id;
    const watchesBefore = atom!.watch.watchCount;
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-live-read.txt")`)).toBe(true);
    const deadline = Date.now() + 5000;
    while (atom!.watch.watchCount < watchesBefore + 1 && Date.now() < deadline) {
      // timer-wait: wait for initial WS watch handshake
      await Bun.sleep(25);
    }
    const watchesBeforeClick = atom!.watch.watchCount;
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-live-read.txt").click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "aaa-live-read.txt" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    expect(await untilInAppFrame(`(document.body?.innerText ?? "").includes("version one")`)).toBe(true);
    const watchDeadline = Date.now() + 5000;
    while (atom!.watch.watchCount < watchesBeforeClick + 1 && Date.now() < watchDeadline) {
      // timer-wait: wait for debounced WS watch update including liveFile
      await Bun.sleep(25);
    }
    const srcV1 = await page!.evaluate<string>(`document.querySelector("iframe.app-frame").src`);

    // 1. Agent edits file while shown uninteracted (< 10 s): frame silently swaps and displays "version two".
    expect((await adminAsk("PATCH", `/api/v1/atoms/${liveFile}`, { doc: { name: "aaa-live-read.txt", type: "atom.file.text", text: "version two" } })).status).toBe(200);
    expect(await page!.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(srcV1)}`)).toBe(true);
    expect(await untilInAppFrame(`(document.body?.innerText ?? "").includes("version two")`)).toBe(true);
    const srcV2 = await page!.evaluate<string>(`document.querySelector("iframe.app-frame").src`);

    // 2. Click inside the reading iframe (simulating user interaction), then agent edits to "version three":
    //    must NOT auto-swap; instead shows "This file has changed" + "Show" in the bar, and clicking "Show" updates it!
    expect(await untilLaidOut(page!, "iframe.app-frame")).toBe(true);
    const rect = await page!.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector("iframe.app-frame").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 40) }; })()`);
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    expect(await page!.until(`document.activeElement?.tagName === "IFRAME" || !document.hasFocus()`)).toBe(true);
    expect((await adminAsk("PATCH", `/api/v1/atoms/${liveFile}`, { doc: { name: "aaa-live-read.txt", type: "atom.file.text", text: "version three" } })).status).toBe(200);
    expect(await page!.until(`document.querySelector(".draft-bar .draft-bar-text")?.textContent === "This file has changed" && document.querySelector(".draft-bar .draft-bar-action")?.textContent === "Show"`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector("iframe.app-frame").src`)).toBe(srcV2);
    await page!.evaluate(`document.querySelector(".draft-bar .draft-bar-action").click()`);
    expect(await page!.until(`document.querySelector("iframe.app-frame")?.src !== ${JSON.stringify(srcV2)}`)).toBe(true);
    expect(await untilInAppFrame(`(document.body?.innerText ?? "").includes("version three")`)).toBe(true);

    // 3. While actively editing, a remote edit never auto-swaps or shows "This file has changed".
    await page!.evaluate(`[...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit").click()`);
    expect(await page!.until(`[...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Done")`)).toBe(true);
    const editSrc = await page!.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
    expect((await adminAsk("PATCH", `/api/v1/atoms/${liveFile}`, { doc: { name: "aaa-live-read.txt", type: "atom.file.text", text: "version four" } })).status).toBe(200);
    // timer-wait: confirm active edit frame does not change across live update window
    await Bun.sleep(450);
    expect(await page!.evaluate<string>(`document.querySelector("iframe.app-frame").src`)).toBe(editSrc);
    expect(await page!.evaluate<boolean>(`document.querySelector(".draft-bar .draft-bar-text")?.textContent !== "This file has changed"`)).toBe(true);
    await adminAsk("DELETE", `/api/v1/atoms/${liveFile}`);
  }, 60_000);

  test("keyboard focus survives mouse view switch, Space from Columns, Back from Open, and reload; keyboard view button keeps focus; folder Show source lives under More; leaving Open tears down iframe", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    // Select alpha.md in Columns.
    expect(await clickWhen(page!, `[...document.querySelectorAll(".col-row")].find(r => r.querySelector(".col-row-name")?.textContent?.trim() === "alpha.md")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".col-row.selected .col-row-name")?.textContent?.trim() === "alpha.md"`)).toBe(true);

    // 1. Mouse click on List view button -> focus moves to chosen row (alpha.md), so ArrowDown works immediately!
    const listBtnPos = await page!.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('.view-switch-btn[data-view="list"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: listBtnPos.x, y: listBtnPos.y, button: "left", clickCount: 1 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: listBtnPos.x, y: listBtnPos.y, button: "left", clickCount: 1 });
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(ids.md1)}`)).toBe(true);
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.querySelector(".atoms-list-row.selected .list-name-text")?.textContent?.trim() === "beta.md"`)).toBe(true);

    // 2. Back to Columns via mouse click -> focus lands on beta.md; pressing Space opens Explorer with focus on beta.md!
    const colBtnPos = await page!.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('.view-switch-btn[data-view="columns"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: colBtnPos.x, y: colBtnPos.y, button: "left", clickCount: 1 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: colBtnPos.x, y: colBtnPos.y, button: "left", clickCount: 1 });
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-col-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);
    await key(" ", "Space", 32);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);

    // 2b. Deterministic regression check: a delayed PUT /api/v1/me/prefs for "columns" resolving after
    // Space switches to "explorer" must neither yank the view back to Columns nor overwrite the server pref.
    await page!.evaluate(`(() => {
      window.__origPrefsFetch = window.fetch.bind(window);
      window.__delayedColPut = false;
      window.__colPutDone = false;
      window.__releaseColPut = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "PUT" && url.includes("/api/v1/me/prefs") && typeof init.body === "string" && init.body.includes('"columns"')) {
          window.__delayedColPut = true;
          await new Promise(resolve => { window.__releaseColPut = resolve; });
          const res = await window.__origPrefsFetch(input, init);
          window.__colPutDone = true;
          return res;
        }
        return window.__origPrefsFetch(input, init);
      };
    })()`);
    const colBtnPosLate = await page!.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('.view-switch-btn[data-view="columns"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: colBtnPosLate.x, y: colBtnPosLate.y, button: "left", clickCount: 1 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: colBtnPosLate.x, y: colBtnPosLate.y, button: "left", clickCount: 1 });
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-col-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);
    await key(" ", "Space", 32);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
    expect(await page!.until(`window.__delayedColPut === true && typeof window.__releaseColPut === "function"`)).toBe(true);
    await page!.evaluate(`window.__releaseColPut()`);
    expect(await page!.until(`window.__colPutDone === true`)).toBe(true);
    // timer-wait: confirm late "columns" PUT response does not yank the view back after settling
    await Bun.sleep(100);
    expect(await page!.evaluate<boolean>(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
    // focus-stayed: Explorer row keeps focus after late "columns" PUT settles
    expect(await page!.evaluate<string>(`document.activeElement?.getAttribute?.("data-tree-id") ?? ""`)).toBe(ids.md2!);
    await page!.evaluate(`if (window.__origPrefsFetch) window.fetch = window.__origPrefsFetch;`);

    // 2c. Regression check: a failed PUT /api/v1/me/prefs for "list" followed by clicking "Changed"
    // must keep the view on List (an order write only applies atoms_order from its response).
    await page!.evaluate(`(() => {
      window.__origPrefsFetch2 = window.fetch.bind(window);
      window.__listPutFailed = false;
      window.__changedPutDone = false;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "PUT" && url.includes("/api/v1/me/prefs") && typeof init.body === "string") {
          if (init.body.includes('"atoms_view":"list"')) {
            window.__listPutFailed = true;
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          if (init.body.includes('"atoms_order"')) {
            const res = await window.__origPrefsFetch2(input, init);
            window.__changedPutDone = true;
            return res;
          }
        }
        return window.__origPrefsFetch2(input, init);
      };
    })()`);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`window.__listPutFailed === true && document.querySelector(".atoms-list-grid") !== null`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".list-col-btn")].find(b => b.textContent?.startsWith("Changed")).click()`);
    expect(await page!.until(`window.__changedPutDone === true`)).toBe(true);
    // timer-wait: confirm order write response does not revert view to Explorer
    await Bun.sleep(100);
    expect(await page!.evaluate<boolean>(`document.querySelector(".atoms-list-grid") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('.col-changed[aria-sort="descending"]') !== null`)).toBe(true);
    await page!.evaluate(`if (window.__origPrefsFetch2) window.fetch = window.__origPrefsFetch2;`);

    // 2d. Regression check: applyPrefsData keeps local view and order choices over stale show_system_atoms answers.
    await page!.evaluate(`(() => {
      window.__origPrefsFetch3 = window.fetch.bind(window);
      window.__sysPutDone = false;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "PUT" && url.includes("/api/v1/me/prefs") && typeof init.body === "string" && init.body.includes('"show_system_atoms"')) {
          await window.__origPrefsFetch3(input, init);
          window.__sysPutDone = true;
          return new Response(
            JSON.stringify({ show_system_atoms: true, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return window.__origPrefsFetch3(input, init);
      };
    })()`);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="More"]').click()`);
    expect(await page!.until(`[...document.querySelectorAll("dialog .row-title")].some(t => t.textContent === "Show system atoms")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll("dialog .row")].find(r => r.textContent?.includes("Show system atoms")).click()`);
    expect(await page!.until(`window.__sysPutDone === true`)).toBe(true);
    // timer-wait: confirm stale view/order in show_system_atoms response does not overwrite local choices
    await Bun.sleep(100);
    expect(await page!.evaluate<boolean>(`document.querySelector(".atoms-list-grid") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('.col-changed[aria-sort="descending"]') !== null`)).toBe(true);
    await page!.evaluate(`if (window.__origPrefsFetch3) window.fetch = window.__origPrefsFetch3;`);
    // Restore show_system_atoms to false and order to name asc before continuing.
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { show_system_atoms: false, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

    // 3. Reload -> focus returns to chosen row (beta.md) in Explorer without needing Tab!
    await page!.reload();
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null && document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);

    // 4. Open from List -> Back from Open tears down iframe (SH8/SH10) AND restores focus to chosen row!
    const listBtnPos2 = await page!.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('.view-switch-btn[data-view="list"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: listBtnPos2.x, y: listBtnPos2.y, button: "left", clickCount: 1 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: listBtnPos2.x, y: listBtnPos2.y, button: "left", clickCount: 1 });
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);
    await key("Enter", "Enter", 13);
    expect(await page!.until(`document.querySelector(".open-surface") !== null && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector(".explorer-back").click()`);
    expect(await page!.until(`document.querySelector(".atoms-list-grid") !== null && document.querySelector("iframe.app-frame") === null && document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);

    // 5. Activating a view button with the keyboard keeps focus on that button (radio-group behavior).
    await page!.evaluate(`document.querySelector('.view-switch-btn[data-view="tiles"]').focus()`);
    await key("Enter", "Enter", 13);
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null && document.activeElement?.getAttribute?.("data-view") === "tiles"`)).toBe(true);

    // 6. Folder "Show source" lives inside "More" disclosure (not exposed before expanding More).
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Subfolder").click()`);
    expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "Subfolder" && document.querySelector(".explorer-info-wrap .inspector-more-part button") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".explorer-info-wrap .source-part")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".explorer-info-wrap .inspector-more-part button").click()`);
    expect(await page!.until(`document.querySelector(".explorer-info-wrap .inspector-more-part .source-part button")?.textContent === "Show source"`)).toBe(true);
  }, 60_000);

  test("unified desktop place-focus rule (a–d): nested Explorer reload, folder-place reload, List/Tiles/Columns Enter & empty folder, and Back out of folder all keep arrow navigation working", async () => {
    await setViewport(1280, 800);
    // Create AA-Nest / Inner / { deep1.txt, deep2.txt }, AA-Nest / EmptySub, and sibling AB-Sibling under My Atoms.
    const nestId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "AA-Nest", type: "atom.folder" } })).body.id as Id;
    const siblingId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "AB-Sibling", type: "atom.folder" } })).body.id as Id;
    const innerId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: nestId, doc: { name: "Inner", type: "atom.folder" } })).body.id as Id;
    const emptySubId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: nestId, doc: { name: "EmptySub", type: "atom.folder" } })).body.id as Id;
    const deep1Id = (await adminAsk("POST", "/api/v1/atoms", { parent_id: innerId, doc: { name: "deep1.txt", type: "atom.file.text", text: "one" } })).body.id as Id;
    const deep2Id = (await adminAsk("POST", "/api/v1/atoms", { parent_id: innerId, doc: { name: "deep2.txt", type: "atom.file.text", text: "two" } })).body.id as Id;

    try {
      // (a) Explorer: choose nested file (AA-Nest / Inner / deep1.txt), reload -> focus waits for Inner to load,
      //     lands on deep1.txt (NOT first tree row), and ArrowDown moves choice to deep2.txt!
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${innerId}`);
      expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent?.trim() === "deep1.txt")`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "deep1.txt").click()`);
      expect(await page!.until(`document.querySelector(".explorer-title")?.textContent?.trim() === "deep1.txt"`)).toBe(true);
      await page!.reload();
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(deep1Id)}`)).toBe(true);
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(deep2Id)} && document.querySelector(".explorer-title")?.textContent?.trim() === "deep2.txt"`)).toBe(true);

      // (b) Explorer: folder (AA-Nest) is the place with nothing chosen, reload -> focus lands on AA-Nest's own row,
      //     and ArrowDown moves choice into AA-Nest's first child (EmptySub)!
      await page!.go(`${origin}/atoms/${nestId}`);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(nestId)}`)).toBe(true);
      await page!.reload();
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(nestId)}`)).toBe(true);
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(emptySubId)} && document.querySelector(".explorer-title")?.textContent?.trim() === "EmptySub"`)).toBe(true);

      // (c) List: Enter on folder AA-Nest enters it and focuses first row (EmptySub); ArrowDown moves choice to Inner!
      //     And (d) List: Back out of AA-Nest returns to My Atoms with focus on AA-Nest (NOT title), and ArrowDown moves choice to AB-Sibling!
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${rootDir}`);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(nestId)}`)).toBe(true);
      // Select AA-Nest explicitly so it is recorded on My Atoms' history step, then press Enter to descend.
      await page!.evaluate(`document.querySelector('[data-list-id="${nestId}"]').click()`);
      expect(await page!.until(`document.querySelector('.atoms-list-row.selected[data-list-id="${nestId}"]') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-list-id="${nestId}"]').focus()`);
      await key("Enter", "Enter", 13);
      expect(await page!.until(`location.pathname === "/atoms/${nestId}" && document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(emptySubId)}`)).toBe(true);
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(innerId)} && document.querySelector('.atoms-list-row.selected[data-list-id="${innerId}"]') !== null`)).toBe(true);

      // Empty folder in List: Enter on EmptySub focuses the list container itself (never body), and Back returns cleanly.
      await key("ArrowUp", "ArrowUp", 38);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(emptySubId)}`)).toBe(true);
      await key("Enter", "Enter", 13);
      expect(await page!.until(`location.pathname === "/atoms/${emptySubId}" && document.activeElement?.classList?.contains("atoms-list-pane") === true`)).toBe(true);
      await page!.evaluate(`history.back()`);
      expect(await page!.until(`location.pathname === "/atoms/${nestId}" && document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(emptySubId)}`)).toBe(true);

      // (d) Back out of AA-Nest to My Atoms: focus lands on AA-Nest (chosen row, NOT title "My Atoms"), ArrowDown moves choice to AB-Sibling!
      await page!.evaluate(`history.back()`);
      expect(await page!.until(`(location.pathname === "/atoms" || location.pathname === "/atoms/${rootDir}") && document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(nestId)}`)).toBe(true);
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(siblingId)} && document.querySelector('.atoms-list-row.selected[data-list-id="${siblingId}"]') !== null`)).toBe(true);

      // Focus is NEVER stolen if the user opened ⌘K search in the meantime.
      await page!.evaluate(`document.querySelector(".side-search").click()`);
      expect(await page!.until(`document.querySelector(".find-box input") !== null && document.activeElement?.closest?.(".find-box") !== null`)).toBe(true);
      await key("Escape", "Escape", 27);
      expect(await page!.until(`document.querySelector(".find-box") === null`)).toBe(true);

      // (c-tiles) Tiles: Enter on AA-Nest focuses first tile (EmptySub), ArrowRight moves choice to Inner!
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "tiles", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${rootDir}`);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tile-id") === ${JSON.stringify(nestId)}`)).toBe(true);
      await key("Enter", "Enter", 13);
      expect(await page!.until(`location.pathname === "/atoms/${nestId}" && document.activeElement?.getAttribute?.("data-tile-id") === ${JSON.stringify(emptySubId)}`)).toBe(true);
      await key("ArrowRight", "ArrowRight", 39);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tile-id") === ${JSON.stringify(innerId)} && document.querySelector('.atom-tile.selected[data-tile-id="${innerId}"]') !== null`)).toBe(true);

      // (c-columns) Columns: reload at AA-Nest with no choice focuses first row in AA-Nest's column, ArrowDown moves choice to Inner!
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${nestId}`);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-col-id") === ${JSON.stringify(emptySubId)}`)).toBe(true);
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-col-id") === ${JSON.stringify(innerId)} && document.querySelector('.col-row.selected[data-col-id="${innerId}"]') !== null`)).toBe(true);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${nestId}`);
      await adminAsk("DELETE", `/api/v1/atoms/${siblingId}`);
    }
  }, 60_000);

  test("tablet touch rail labels never clip at 1112x834 / 834x1112, VirtualList row height matches drawn rows across desktop/tablet/phone, and 10 px phone scroll steps move rows by 10 px", async () => {
    // 1. Tablet rail at 1112x834 and 834x1112 with touch: no rail label has scrollWidth > clientWidth.
    await page!.go(`${origin}/atoms/${ids.walk}`);
    for (const [w, h] of [
      [1112, 834],
      [834, 1112],
    ] as const) {
      await setViewport(w, h, { touch: true });
      await page!.evaluate(`(() => { const b = document.querySelector(".side-bar"); if (b && !b.classList.contains("rail")) document.querySelector(".side-toggle")?.click(); })()`);
      expect(await page!.until(`document.querySelector(".side-bar.rail") !== null`)).toBe(true);
      await nextFrames(page!, 2);
      const railCheck = await page!.evaluate<{ count: number; clipped: Array<{ text: string; sw: number; cw: number }> }>(`(() => {
        const labels = [...document.querySelectorAll(".side-bar.rail .side-place-label")];
        const clipped = labels
          .map(el => ({ text: el.textContent?.trim() ?? "", sw: Math.round(el.scrollWidth), cw: Math.round(el.clientWidth) }))
          .filter(x => x.sw > x.cw);
        return { count: labels.length, clipped };
      })()`);
      expect(railCheck.count).toBeGreaterThanOrEqual(4);
      expect(railCheck.clipped).toEqual([]);
    }
    // Restore expanded sidebar for subsequent checks.
    await page!.evaluate(`(() => { const b = document.querySelector(".side-bar.rail"); if (b) document.querySelector(".side-toggle")?.click(); })()`);

    // Helper: assert drawn row height matches VirtualList's calculated data-row-height within ±0.5 px.
    const checkRowHeightParity = async (vlistSel: string, rowSel: string) => {
      expect(await page!.until(`document.querySelector(${JSON.stringify(vlistSel)})?.dataset?.rowHeight !== undefined && document.querySelector(${JSON.stringify(rowSel)}) !== null`)).toBe(true);
      await nextFrames(page!, 2);
      const res = await page!.evaluate<{ calc: number; drawn: number }>(`(() => {
        const vl = document.querySelector(${JSON.stringify(vlistSel)});
        const row = vl.querySelector(${JSON.stringify(rowSel)});
        return { calc: parseFloat(vl.dataset.rowHeight), drawn: row.getBoundingClientRect().height };
      })()`);
      expect(Math.abs(res.calc - res.drawn)).toBeLessThanOrEqual(0.5);
      return res;
    };

    // 2. Desktop (1280x800): Explorer, List, and Columns row-height parity.
    await setViewport(1280, 800, { touch: false });
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.walk}`);
    await checkRowHeightParity(".explorer-tree", ".vlist-item");

    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    await checkRowHeightParity(".atoms-list-grid", ".vlist-item");

    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="columns"]')`)).toBe(true);
    await checkRowHeightParity(".column.last .col-vlist", ".vlist-item");

    // 3. Tablet (1112x834 touch): Explorer and List row-height parity.
    await setViewport(1112, 834, { touch: true });
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    await checkRowHeightParity(".explorer-tree", ".vlist-item");

    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    await checkRowHeightParity(".atoms-list-grid", ".vlist-item");

    // 4. Phone (390x844 touch): row-height parity AND 10 px scroll steps through 30 rows move a visible row by exactly 10 px each time.
    await setViewport(390, 844, { touch: true });
    await page!.go(`${origin}/atoms/${ids.walk}`);
    const phoneHeights = await checkRowHeightParity(".phone-vlist", ".vlist-item");
    const steps = Math.ceil((30 * phoneHeights.drawn) / 10);
    await page!.evaluate(`(async () => { window.scrollTo(0, 0); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
    // Each step waits for a drawn frame, and one evaluation has 15 s: a few steps at a time, so a
    // machine that draws slowly takes longer instead of failing.
    const scrollAudit = { checked: 0, maxDrift: 0, worstStep: -1, worstDelta: 0 };
    for (let from = 1; from <= steps; from += 20) {
      const part = await page!.evaluate<typeof scrollAudit>(`(async () => {
        let checked = 0;
        let maxDrift = 0;
        let worstStep = -1;
        let worstDelta = 0;
        for (let step = ${from}; step <= ${Math.min(steps, from + 19)}; step++) {
          // Pick a currently mid-screen row before scrolling by 10 px.
          const beforeRows = [...document.querySelectorAll(".phone-vlist .phone-atom-row[data-live-id]")];
          const anchor = beforeRows.find(el => {
            const r = el.getBoundingClientRect();
            return r.top >= 180 && r.bottom <= window.innerHeight - 100;
          });
          const anchorId = anchor?.getAttribute("data-live-id") ?? null;
          const topBefore = anchor ? anchor.getBoundingClientRect().top : 0;
          const yBefore = window.scrollY;
          window.scrollTo(0, yBefore + 10);
          await new Promise(r => requestAnimationFrame(r));
          const yAfter = window.scrollY;
          const expectedMove = yAfter - yBefore;
          if (anchorId && expectedMove === 10) {
            const afterEl = document.querySelector('.phone-vlist .phone-atom-row[data-live-id="' + CSS.escape(anchorId) + '"]');
            if (afterEl) {
              const topAfter = afterEl.getBoundingClientRect().top;
              const actualMove = topBefore - topAfter;
              const drift = Math.abs(actualMove - 10);
              checked++;
              if (drift > maxDrift) {
                maxDrift = drift;
                worstStep = step;
                worstDelta = actualMove;
              }
            }
          }
        }
        return { checked, maxDrift, worstStep, worstDelta };
      })()`);
      scrollAudit.checked += part.checked;
      if (part.maxDrift > scrollAudit.maxDrift) Object.assign(scrollAudit, { maxDrift: part.maxDrift, worstStep: part.worstStep, worstDelta: part.worstDelta });
    }
    expect(scrollAudit.checked).toBeGreaterThanOrEqual(steps - 5);
    expect(scrollAudit.maxDrift).toBeLessThanOrEqual(0.5);
  }, 60_000);
  test("rapid view switching followed by immediate reload keeps the last chosen view via pagehide keepalive", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".atoms-list-grid") !== null`)).toBe(true);

    // Delay the first PUT ("columns") so Explorer and Tiles are still queued in pendingPatch when reload fires.
    await page!.evaluate(`(() => {
      window.__prefsPuts = [];
      window.__columnsPutDone = false;
      window.__origReloadFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "PUT" && url.includes("/api/v1/me/prefs") && !init.keepalive) {
          const body = typeof init.body === "string" ? init.body : "";
          window.__prefsPuts.push(body);
          if (body.includes('"columns"')) {
            await new Promise((_, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
            });
            if (!init.signal?.aborted) window.__columnsPutDone = true;
          }
        }
        return window.__origReloadFetch(input, init);
      };
    })()`);

    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="columns"]')`)).toBe(true);
    expect(await page!.until(`window.__prefsPuts.length === 1`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.view-switch-btn[data-view="explorer"].active') !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.view-switch-btn[data-view="tiles"].active') !== null`)).toBe(true);
    const beforeReload = await page!.evaluate<{ puts: string[]; columnsDone: boolean }>(`({ puts: window.__prefsPuts, columnsDone: window.__columnsPutDone })`);
    expect(beforeReload.columnsDone).toBe(false);
    expect(beforeReload.puts.length).toBe(1);
    expect(beforeReload.puts[0]).toContain('"columns"');
    expect(beforeReload.puts.some(b => b.includes('"explorer"') || b.includes('"tiles"'))).toBe(false);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null`)).toBe(true);
    // Clean up view preference back to explorer.
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
  }, 60_000);

  test("FL2: pagehide aborts an in-flight prefs PUT and merges it with queued changes (one choice & two choices)", async () => {
    const prefsUrl = "/api/v1/me/prefs";
    // One choice: in-flight PUT delayed, reload immediately -> keepalive PUT persists it.
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", prefsUrl, { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector('.view-switch-btn[data-view="list"]') !== null`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__origPrefsFetch = window.fetch.bind(window);
      window.__putInFlight = 0;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "PUT" && url.includes("/api/v1/me/prefs") && !init.keepalive) {
          window.__putInFlight++;
          await new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        }
        return window.__origPrefsFetch(input, init);
      };
    })()`);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`window.__putInFlight === 1`)).toBe(true);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".atoms-list-grid") !== null`)).toBe(true);
    expect((await adminAsk("GET", prefsUrl)).body.atoms_view).toBe("list");

    // Two choices: first PUT held (`tiles`), second queued (`columns`) -> merged keepalive persists `columns`.
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector('.view-switch-btn[data-view="tiles"]') !== null`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__origPrefsFetch2 = window.fetch.bind(window);
      window.__putInFlight2 = 0;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "PUT" && url.includes("/api/v1/me/prefs") && !init.keepalive) {
          window.__putInFlight2++;
          await new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        }
        return window.__origPrefsFetch2(input, init);
      };
    })()`);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`window.__putInFlight2 === 1`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="columns"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.view-switch-btn[data-view="columns"].active') !== null`)).toBe(true);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".atoms-columns-pane, .column") !== null`)).toBe(true);
    expect((await adminAsk("GET", prefsUrl)).body.atoms_view).toBe("columns");
    expect((await adminAsk("PUT", prefsUrl, { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
  }, 60_000);

  test("#309 H14: shell keeps natural order on initial load, create, rename, reload, and Name descending", async () => {
    if (chrome === null || page === undefined) return;
    await setViewport(1280, 800, { touch: false });
    const box = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "OrderBox", type: "atom.folder" } })).id;
    for (const name of ["Work", "drafts", "file 10", "file 2"]) {
      await atom!.kernel.create({ parent_id: box, doc: { name, type: "atom.file.text", text: name } });
    }
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page.go(`${origin}/atoms/${box}`);
    const rowNames = () =>
      page!.evaluate<string[]>(
        `[...document.querySelectorAll('.atoms-list-row .list-name-text')].map(el => el.textContent.replace(/[\\u2068\\u2069]/g, '').trim())`,
      );
    expect(await page.until(`document.querySelectorAll('.atoms-list-row .list-name-text').length === 4`)).toBe(true);
    expect(await rowNames()).toEqual(["drafts", "file 2", "file 10", "Work"]);

    // Create a row via API (live update) and verify natural insertion order.
    const made = await adminAsk("POST", "/api/v1/atoms", { parent_id: box, doc: { name: "file 3", type: "atom.file.text", text: "3" } });
    expect(made.status).toBe(201);
    expect(await page.until(`document.querySelectorAll('.atoms-list-row .list-name-text').length === 5`)).toBe(true);
    expect(await rowNames()).toEqual(["drafts", "file 2", "file 3", "file 10", "Work"]);

    // Rename "file 3" -> "alpha" and verify live reorder matches H14.
    const ren = await adminAsk("PATCH", `/api/v1/atoms/${made.body.id}`, { doc: { name: "alpha", type: "atom.file.text", text: "3" }, revision: made.body.revision });
    expect(ren.status).toBe(200);
    expect(await page.until(`[...document.querySelectorAll('.atoms-list-row .list-name-text')].map(el => el.textContent.replace(/[\\u2068\\u2069]/g, '').trim())[0] === "alpha"`)).toBe(true);
    expect(await rowNames()).toEqual(["alpha", "drafts", "file 2", "file 10", "Work"]);

    // Reload: nothing moves.
    await page.go(`${origin}/atoms/${box}`);
    expect(await page.until(`document.querySelectorAll('.atoms-list-row .list-name-text').length === 5`)).toBe(true);
    expect(await rowNames()).toEqual(["alpha", "drafts", "file 2", "file 10", "Work"]);

    // Name descending: exact reverse of H14.
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "desc" } })).status).toBe(200);
    await page.go(`${origin}/atoms/${box}`);
    expect(await page.until(`document.querySelectorAll('.atoms-list-row .list-name-text').length === 5`)).toBe(true);
    expect(await rowNames()).toEqual(["Work", "file 10", "file 2", "drafts", "alpha"]);

    // UX10: ties under Kind keep name ascending in BOTH directions (same type: atom.file.text).
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "kind", dir: "asc" } })).status).toBe(200);
    await page.go(`${origin}/atoms/${box}`);
    expect(await page.until(`document.querySelectorAll('.atoms-list-row .list-name-text').length === 5`)).toBe(true);
    expect(await rowNames()).toEqual(["alpha", "drafts", "file 2", "file 10", "Work"]);

    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "kind", dir: "desc" } })).status).toBe(200);
    await page.go(`${origin}/atoms/${box}`);
    expect(await page.until(`document.querySelectorAll('.atoms-list-row .list-name-text').length === 5`)).toBe(true);
    expect(await rowNames()).toEqual(["alpha", "drafts", "file 2", "file 10", "Work"]);
  }, 60_000);
});

test("UX10: sortAtoms keeps name ascending on equal updated_at in both asc and desc directions", async () => {
  const restore = installShellGlobals();
  try {
    const MOD = "../shell/atoms-store";
    const { sortAtoms } = (await import(MOD)) as {
      sortAtoms: (
        atoms: ReadonlyArray<{ id: string; name: string; type: string; system: boolean; updated_at?: string }>,
        order: { by: "name" | "changed" | "kind"; dir: "asc" | "desc" },
        tooMany: boolean,
      ) => Array<{ name: string }>;
    };
    const sameTime = "2026-12-20T12:00:00.000Z";
    const items = [
      { id: "1", name: "Work", type: "atom.file.text", system: false, updated_at: sameTime },
      { id: "2", name: "drafts", type: "atom.file.text", system: false, updated_at: sameTime },
      { id: "3", name: "file 10", type: "atom.file.text", system: false, updated_at: sameTime },
      { id: "4", name: "file 2", type: "atom.file.text", system: false, updated_at: sameTime },
    ];
    expect(sortAtoms(items, { by: "changed", dir: "asc" }, false).map(a => a.name)).toEqual(["drafts", "file 2", "file 10", "Work"]);
    expect(sortAtoms(items, { by: "changed", dir: "desc" }, false).map(a => a.name)).toEqual(["drafts", "file 2", "file 10", "Work"]);
  } finally {
    restore();
  }
});

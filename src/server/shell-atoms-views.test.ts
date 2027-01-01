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
import { digestOf, guardOf } from "./secrets";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, followWatch, nextFrames, openChrome, pressFindKey, pressMouse, requireChromeInCi, resize, shellReady, showPasswordSignIn, typeInPage, untilLaidOut, watchReady, type Page } from "./testing/chrome";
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

/** Goes Home, then removes: a page that stands in what is removed steps up by itself, and that step can stop the next test's load. */
async function leaveAndRemove(...removed: string[]): Promise<void> {
  await page!.go(`${origin}/`);
  for (const id of removed) await atom!.kernel.remove(id as Id).catch(() => {});
}

/** Where the bar has room for the changed time beside a path: 1280 in the system's font; DejaVu, the test image's on Linux, is wider. */
const ROOMY_WIDTH = process.platform === "linux" ? 1600 : 1280;

/** Presses Move to Bin's key as this system has it. */
async function pressBinKey(): Promise<void> {
  const mac = await page!.evaluate<boolean>(`/mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent)`);
  if (mac) {
    await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, modifiers: 4 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, modifiers: 4 });
  } else {
    await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  }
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

/**
 * Back to Notes, and `name` opened there with a key before the view has given its own focus. What follows a paint
 * (Preact's effects: a frame, or 35 ms) is held until the row is open, as on a machine too busy to paint in between.
 */
async function openBeforeLateFocus(name: string, press: string): Promise<void> {
  const seen = await page!.evaluate<{ drawn: boolean; held: number; opened: boolean }>(`(async () => {
    const frame = window.requestAnimationFrame, start = window.setTimeout, held = [];
    const until = async f => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => start.call(window, r, 10)); return Boolean(f()); };
    const last = () => document.querySelector(".crumbs .crumb-last")?.textContent?.trim();
    const row = () => [...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent?.includes(${JSON.stringify(name)}));
    window.requestAnimationFrame = run => (held.push(() => run(performance.now())), 0);
    window.setTimeout = (run, after, ...rest) => (after === 35 ? (held.push(() => run(...rest)), 0) : start.call(window, run, after, ...rest));
    try {
      // What the drawing before left runs first: Preact asks for one frame for all that waits, so that a later drawing would join it and nothing be held.
      do {
        for (const run of held.splice(0)) run();
        await new Promise(r => frame.call(window, () => start.call(window, r)));
      } while (held.length > 0);
      history.back();
      const drawn = await until(() => last() === "Notes" && row());
      const waiting = held.length;
      row()?.focus();
      row()?.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(press)}, bubbles: true, cancelable: true }));
      return { drawn, held: waiting, opened: await until(() => last() === ${JSON.stringify(name)}) };
    } finally {
      window.requestAnimationFrame = frame;
      window.setTimeout = start;
      for (const run of held) run();
    }
  })()`);
  expect(seen.drawn && seen.opened).toBe(true);
  expect(seen.held).toBeGreaterThan(0);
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
  await followWatch(page);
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
    expect(await untilLaidOut(page!, '.top-bar button[aria-label="Info"]')).toBe(true);
    const infoLeft = () => page!.evaluate<number>(`Math.round(document.querySelector('.top-bar button[aria-label="Info"]').getBoundingClientRect().left)`);
    const leftExplorer = await infoLeft();

    // Switch to List -> Tiles -> Columns -> verify ⓘ stays at the exact same pixel and Columns toggles panel with ⓘ.
    for (const viewId of ["list", "tiles", "columns"] as const) {
      expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="${viewId}"]')`)).toBe(true);
      const sel = viewId === "list" ? ".atoms-list-pane" : viewId === "tiles" ? ".atoms-tiles-pane" : ".atoms-columns";
      expect(await untilLaidOut(page!, sel)).toBe(true);
      expect(Math.abs((await infoLeft()) - leftExplorer)).toBeLessThanOrEqual(1);
    }

    // In Columns: ⓘ toggles the right inspector panel off and back on.
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".inspector-pane")`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="Info"]').click()`);
    expect(await page!.until(`!document.querySelector(".inspector-pane")`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="Info"]').click()`);
    expect(await page!.until(`!!document.querySelector(".inspector-pane")`)).toBe(true);

    // Switch to List at wide viewport (1440×900 -> pane >= 1,100px): Information panel auto-opens, and explicit close persists for session.
    await setViewport(1440, 900);
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-list-pane") !== null && document.querySelector(".atoms-info-pane") !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="Info"]').click()`);
    expect(await page!.until(`!document.querySelector(".atoms-info-pane")`)).toBe(true);
    // Switching Tiles -> List respects explicit close for this session.
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-list-pane") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".atoms-info-pane")`)).toBe(true);

    // Persist `atoms_view: "tiles"` across reload.
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="tiles"]')`)).toBe(true);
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
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
  }, 45_000);

  test("Explorer tree toggle, direct file link Open surface, cross-folder Prev/Next, reload keeps choice, no-app info, draft marks, Tablet split & PhoneRead", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

    // 1a. Direct file link `/atoms/<md1>` with Explorer chosen opens inside Explorer with its tree (no Open surface, no Previous/Next).
    await page!.go(`${origin}/atoms/${ids.md1}`);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null && document.querySelector(".explorer-tree-pane") !== null && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".open-surface")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('button[aria-label="Previous"]') === null && document.querySelector('button[aria-label="Next"]') === null`)).toBe(true);
    expect(await page!.evaluate<string>(`document.title`)).toContain("alpha.md");

    // 1b. Direct file link `/atoms/<md1>` with List chosen opens straight into Open surface (tree hidden, chevron-only Back returns to folder, Prev/Next present).
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.md1}`);
    expect(await page!.until(`document.querySelector(".open-surface") !== null && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".explorer-tree-pane")`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".explorer-back")?.textContent?.trim() ?? ""`)).toBe("");
    expect(await page!.evaluate<string>(`document.querySelector(".explorer-back")?.getAttribute("aria-label") ?? ""`)).toBe("Back to Notes");
    expect(await page!.evaluate<boolean>(`document.querySelector('button[aria-label="Previous"]') !== null && document.querySelector('button[aria-label="Next"]') !== null`)).toBe(true);
    // File name stays on screen and readable at 820 and 1440.
    for (const w of [820, 1440]) {
      await setViewport(w, 800);
      expect(await page!.evaluate<boolean>(`(() => {
        const name = document.querySelector(".crumbs .crumb-last");
        const bar = document.querySelector(".top-bar");
        if (!name || !bar) return false;
        const nr = name.getBoundingClientRect();
        const br = bar.getBoundingClientRect();
        return nr.width >= 24 && nr.left >= br.left && nr.right <= br.right + 1;
      })()`)).toBe(true);
    }
    // Direct link time stays uncut at 1440 (bar meta never squeezed by crumbs-host).
    expect(
      await page!.evaluate<boolean>(`(() => {
        const meta = document.querySelector(".atoms-bar-meta");
        const when = document.querySelector(".atoms-bar-when");
        if (!meta) return false;
        if (when && when.scrollWidth > when.clientWidth + 0.5) return false;
        return meta.scrollWidth <= meta.clientWidth + 0.5;
      })()`),
    ).toBe(true);
    await setViewport(1280, 800);
    await page!.evaluate(`document.querySelector(".explorer-back").click()`);
    expect(await page!.until(`location.pathname === "/atoms/${ids.notes}" && document.querySelector(".atoms-list-grid") !== null && !document.querySelector(".open-surface")`)).toBe(true);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null && document.querySelector(".explorer-tree-pane") !== null`)).toBe(true);
    // Explorer has no Previous/Next buttons in the bar (the tree steps between files).
    expect(await page!.evaluate<boolean>(`document.querySelector('button[aria-label="Previous"]') === null && document.querySelector('button[aria-label="Next"]') === null`)).toBe(true);

    // 2. Clicking a folder in Explorer chooses it (shows its contents as List rows, facts behind Info) AND toggles open/closed.
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Subfolder")`)).toBe(true);
    const histBefore = await page!.evaluate<number>(`history.length`);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Subfolder").click()`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "nested.md") && document.querySelector(".explorer-content")?.hasAttribute("data-next")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Subfolder" && [...document.querySelectorAll(".explorer-folder-pane .list-name-text")].some(e => e.textContent?.trim() === "nested.md")`)).toBe(true);
    // Folder facts are behind the Info button, not inline beside its rows.
    expect(await page!.evaluate<boolean>(`!document.querySelector(".explorer-info-wrap .inspector")`)).toBe(true);

    // 3. Selecting `nested.md` inside `Subfolder` updates URL via replaceState (no extra history step), so reload restores it!
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "nested.md").click()`);
    expect(await page!.until(`location.pathname === "/atoms/${ids.sub}" && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "nested.md" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    expect(await page!.evaluate<number>(`history.length`)).toBe(histBefore);
    await page!.reload();
    expect(await page!.until(`location.pathname === "/atoms/${ids.sub}" && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "nested.md" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);

    // 4. Prev/Next across folders updates the title and the place (how much of the way is folded depends on the room).
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Subfolder")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Subfolder").click()`);
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "nested.md") && document.querySelector(".explorer-content")?.hasAttribute("data-next") && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Subfolder"`)).toBe(true);
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "nested.md" && location.pathname === "/atoms/${ids.sub}"`)).toBe(true);

    // 5. No-app atom (`mystery.bin`) shows Information panel + "No app opens this type." + closed "More" + "Show source" last.
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "mystery.bin").click()`);
    expect(await page!.until(`document.querySelector(".explorer-info-wrap")?.textContent?.includes("No app opens this type.")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`![...document.querySelectorAll(".inspector dt")].some(d => d.textContent === "Revision")`)).toBe(true);
    // Inspector "…" menu omits "Info" while Info is open.
    expect(await clickWhen(page!, `document.querySelector('[data-live-id="inspector:actions"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atom-menu') !== null`)).toBe(true);
    const inspMenuLabels = await page!.evaluate<string[]>(`[...document.querySelectorAll('.atom-menu [role="menuitem"]')].map(el => el.querySelector('.atom-menu-label')?.textContent?.trim() ?? "")`);
    expect(inspMenuLabels).not.toContain("Info");
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    expect(await page!.until(`document.querySelector('.atom-menu') === null`)).toBe(true);
    await page!.evaluate(`document.querySelector(".inspector .inspector-more-part button").click()`);
    expect(await page!.until(`[...document.querySelectorAll(".inspector .fields.info-more dt")].some(d => d.textContent === "Revision")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!!document.querySelector(".explorer-info-wrap .inspector-more-part .source-part button")`)).toBe(true);

    // 6. Edit a Markdown file, leave unsaved draft by moving on in tree -> asks nothing, marks "Draft", returning replaces Edit with "Continue draft" (no band).
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "draft-note.md").click()`);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "draft-note.md" && [...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Edit")`)).toBe(true);
    // Write a draft via API (same endpoint the editor uses) to test Draft mark + "Continue draft" deterministically.
    expect((await adminAsk("PUT", `/api/v1/atoms/${ids.editTarget}/draft`, { text: "Unsaved draft body", revision: 1, base: null })).status).toBe(200);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "alpha.md").click()`);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md"`)).toBe(true);
    await page!.reload();
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "draft-note.md" && r.querySelector(".tree-draft")?.textContent === "Draft")`)).toBe(true);
    expect(await page!.until(`[...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Continue draft") && !document.querySelector(".draft-bar")`)).toBe(true);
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
    expect(await clickWhen(page!, `document.querySelector(".phone-read-bar") !== null ? document.querySelector(".phone-read-bar .button.primary") : null`)).toBe(true);
    expect(await page!.until(`!document.querySelector(".phone-read-bar") && [...document.querySelectorAll(".phone-read .top-bar button")].some(b => b.textContent?.trim() === "Done")`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll(".phone-read .top-bar button")].find(b => b.textContent?.trim() === "Done").click()`);
    expect(await page!.until(`document.querySelector(".phone-read-bar") !== null`)).toBe(true);
    await setViewport(1280, 800);
  }, 60_000);

  test("multi-page sorting (Name desc, Changed newest first, Kind), 1,005-item virtualization & ARIA, and > 1,000 sort fallback clears on Name asc", async () => {
    await setViewport(1280, 800);
    await page!.go(`${origin}/atoms/${ids.sortable}`);
    // Switch to List view to inspect columns & sort headers.
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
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
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] [aria-label="Order by"] [role="menuitemradio"]')].find(r => r.textContent?.trim().startsWith("Name"))`)).toBe(true);
    expect(await page!.until(`!(document.querySelector(".banner.info")?.textContent ?? "").includes(${JSON.stringify(TOO_MANY_SORT_SENTENCE)})`)).toBe(true);

    // Switch to Explorer on 1,005-item folder: verify virtualized tree (< 80 treeitems) & aria-setsize="-1" while paginated.
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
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
    expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "nested.md") && document.querySelector(".explorer-content")?.hasAttribute("data-next")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('[role="tree"]') === window.__treeEl`)).toBe(true);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
  }, 60_000);

  test("watch while live: scrolled far down preserves choice & scroll; remote delete moves choice to neighbour; remote delete while editing keeps edit frame + warning banner; local delete moves choice to neighbour", async () => {
    // Dedicated user + browser page so earlier tests sharing `admin` never crowd the 30/10s per-user watch window.
    const k = atom!.kernel;
    let watchUserId!: Id;
    let watchAuthMemberId!: Id;
    let watchDir!: Id;
    let watchNotes!: Id;
    let watchHuge!: Id;
    await k.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      const userdirs = (await tx.byUrn("userdirs"))!;
      const rbac = (await tx.byUrn("rbac"))!;
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const authMembers = (await tx.byUrn("group/authenticated/members"))!;
      watchUserId = (await tx.create({ parent_id: users.id, doc: { name: "watch-live@atom.test", type: "atom.user" } })).id;
      watchAuthMemberId = (await tx.create({ parent_id: authMembers.id, doc: { name: watchUserId, type: "atom.group.member", system: true } })).id;
      watchDir = (await tx.create({ parent_id: userdirs.id, doc: { name: watchUserId, type: "atom.user.directory" } })).id;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: watchDir, type: "atom.rbac", system: true } });
      await tx.create({ parent_id: list.id, doc: { name: watchUserId, type: "atom.rbac.user", role_id: ownerRole.id, system: true } });
      watchNotes = (await tx.create({ parent_id: watchDir, doc: { name: "Notes", type: "atom.folder" } })).id;
      await tx.create({ parent_id: watchNotes, doc: { name: "alpha.md", type: "atom.file.markdown", text: "# Alpha\n\nsurvivor" } });
      watchHuge = (await tx.create({ parent_id: watchDir, doc: { name: "Huge", type: "atom.folder" } })).id;
      for (let i = 0; i < 1005; i++) {
        await tx.create({
          parent_id: watchHuge,
          doc: { name: `row-${String(i).padStart(4, "0")}.txt`, type: "atom.file.text", text: `line ${i}` },
        });
      }
    });
    const watchToken = (await makeSession(k, watchUserId, "password")).token;
    const watchCookie = `${atom!.gate.cookie}=${watchToken}`;
    const watchGuard = guardOf(atom!.gate.key, digestOf(watchToken));
    const watchAsk = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const headers: Record<string, string> = { host: `localhost:${atom!.port}`, origin, cookie: watchCookie };
      if (method !== "GET") headers["x-atom-guard"] = watchGuard;
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text === "" ? null : JSON.parse(text) };
    };
    const watchPage = await openChrome(chrome!);
    try {
      await followWatch(watchPage);
      await watchPage.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await watchPage.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await resize(watchPage, { width: 1280, height: 800, mobile: false }, shellReady(800));
      await watchPage.send("Network.enable");
      await watchPage.send("Network.setCookie", {
        name: atom!.gate.cookie,
        value: watchToken,
        url: origin,
        httpOnly: true,
        sameSite: "Lax",
      });

      // 1. Live update while scrolled past page 5 in Huge folder does NOT move choice or jump scroll.
      await watchPage.go(`${origin}/atoms/${watchHuge}`);
      expect(await clickWhen(watchPage, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
      expect(await watchPage.until(`document.querySelector(".atoms-list-grid") !== null`)).toBe(true);
      expect(await watchPage.until(`document.querySelectorAll(".atoms-list-row").length >= 15`)).toBe(true);
      expect(await watchReady(watchPage)).toBe(true);
      // Load 6 pages (600 items) by scrolling down repeatedly, reading live row height (36 px fine / 44 px coarse Linux CI).
      const rowH = await watchPage.evaluate<number>(`document.querySelector(".atoms-list-row")?.getBoundingClientRect().height || 44`);
      for (let step = 0; step < 12; step++) {
        const prevH = await watchPage.evaluate<number>(`document.querySelector(".atoms-list-grid").scrollHeight`);
        await watchPage.evaluate(`(() => { const g = document.querySelector(".atoms-list-grid"); g.scrollTop = g.scrollHeight; })()`);
        if (prevH >= Math.ceil(580 * rowH)) break;
        await watchPage.until(`document.querySelector(".atoms-list-grid").scrollHeight > ${prevH}`);
        if (await watchPage.evaluate<boolean>(`document.querySelector(".atoms-list-grid").scrollHeight >= ${Math.ceil(580 * rowH)}`)) break;
      }
      await watchPage.evaluate(`document.querySelector(".atoms-list-grid").scrollTop = ${Math.round(550 * rowH)}`);
      expect(await watchPage.until(`[...document.querySelectorAll(".atoms-list-row .list-name-text")].some(e => e.textContent?.trim() === "row-0550.txt")`)).toBe(true);
      await watchPage.evaluate(`[...document.querySelectorAll(".atoms-list-row")].find(r => r.querySelector(".list-name-text")?.textContent?.trim() === "row-0550.txt").click()`);
      const beforeScroll = await watchPage.evaluate<number>(`document.querySelector(".atoms-list-grid").scrollTop`);
      expect(beforeScroll).toBeGreaterThan(5000);

      // Trigger live update by creating a new sibling atom at the top of Huge.
      await watchPage.evaluate(`(() => {
        window.__hugeOrigFetch = window.fetch.bind(window);
        window.__hugeReadsInFlight = 0;
        window.__hugeReadsDone = 0;
        window.fetch = (...args) => {
          const u = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0]?.url ?? "";
          const track = u.includes(${JSON.stringify(`/atoms/${watchHuge}/`)});
          if (track) window.__hugeReadsInFlight++;
          return window.__hugeOrigFetch(...args).finally(() => {
            if (track) {
              window.__hugeReadsInFlight = Math.max(0, window.__hugeReadsInFlight - 1);
              window.__hugeReadsDone++;
            }
          });
        };
      })()`);
      const resBeforeLive = await watchPage.evaluate<number>(`performance.getEntriesByType("resource").length`);
      const liveRes = await watchAsk("POST", "/api/v1/atoms", { parent_id: watchHuge, doc: { name: "aaa-live-ping.txt", type: "atom.file.text", text: "ping" } });
      expect(liveRes.status).toBe(201);
      const liveAdded = liveRes.body.id as Id;
      try {
        expect(
          await watchPage.until(
            `window.__hugeReadsDone >= 1 && window.__hugeReadsInFlight === 0 && performance.getEntriesByType("resource").slice(${resBeforeLive}).some(e => e.name.includes(${JSON.stringify(`/atoms/${watchHuge}/`)}) && e.responseEnd > 0)`,
          ),
        ).toBe(true);
        // timer-wait: confirm WS live refresh does not move choice or jump scroll past page 5
        await Bun.sleep(200);
        expect(await watchPage.until(`window.__hugeReadsInFlight === 0`)).toBe(true);
        const afterLive = await watchPage.evaluate<{ scroll: number; selected: string | null }>(`({
          scroll: document.querySelector(".atoms-list-grid").scrollTop,
          selected: document.querySelector(".atoms-list-row.selected .list-name-text")?.textContent?.trim() ?? null,
        })`);
        expect(Math.abs(afterLive.scroll - beforeScroll)).toBeLessThan(120);
        expect(afterLive.selected).toBe("row-0550.txt");
      } finally {
        await watchPage.evaluate(`if (window.__hugeOrigFetch) { window.fetch = window.__hugeOrigFetch; delete window.__hugeOrigFetch; }`).catch(() => {});
        await watchAsk("DELETE", `/api/v1/atoms/${liveAdded}`);
      }

      // 2. Remote delete of chosen atom in Explorer moves choice cleanly to surviving neighbour.
      expect(await clickWhen(watchPage, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
      const victim1Res = await watchAsk("POST", "/api/v1/atoms", { parent_id: watchNotes, doc: { name: "aaa-victim.md", type: "atom.file.markdown", text: "bye" } });
      expect(victim1Res.status).toBe(201);
      const victim1 = victim1Res.body.id as Id;
      await watchPage.go(`${origin}/atoms/${watchNotes}`);
      expect(await watchPage.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-victim.md")`)).toBe(true);
      expect(await watchReady(watchPage)).toBe(true);
      await watchPage.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-victim.md").click()`);
      expect(await watchPage.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "aaa-victim.md"`)).toBe(true);
      expect((await watchAsk("DELETE", `/api/v1/atoms/${victim1}`)).status).toBe(200);
      expect(await watchPage.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() !== "aaa-victim.md" && document.querySelector('[role="treeitem"].selected') !== null`)).toBe(true);

      // 3. Remote delete while actively EDITING keeps edit frame open + shows warning banner (never discards typed text!).
      const editVictimRes = await watchAsk("POST", "/api/v1/atoms", { parent_id: watchNotes, doc: { name: "aaa-edit-victim.md", type: "atom.file.markdown", text: "keep this text" } });
      expect(editVictimRes.status).toBe(201);
      const editVictim = editVictimRes.body.id as Id;
      expect(await watchPage.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-edit-victim.md")`)).toBe(true);
      await watchPage.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-edit-victim.md").click()`);
      expect(await clickWhen(watchPage, `document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "aaa-edit-victim.md" ? [...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit") : null`)).toBe(true);
      expect(await watchPage.until(`[...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Done") && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
      expect((await watchAsk("DELETE", `/api/v1/atoms/${editVictim}`)).status).toBe(200);
      expect(await watchPage.until(`(document.querySelector(".banner.failure")?.textContent ?? "").includes("This file was deleted. Copy your text before leaving.") && document.querySelector("iframe.app-frame") !== null`)).toBe(true);

      // 3b. Held live answer across a visit change on the same open edit file retries and still shows the deleted banner.
      const editVisitVictimRes = await watchAsk("POST", "/api/v1/atoms", { parent_id: watchNotes, doc: { name: "aaa-edit-visit.md", type: "atom.file.markdown", text: "keep across visit" } });
      expect(editVisitVictimRes.status).toBe(201);
      const editVisitVictim = editVisitVictimRes.body.id as Id;
      expect(await watchPage.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-edit-visit.md")`)).toBe(true);
      await watchPage.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-edit-visit.md").click()`);
      expect(await clickWhen(watchPage, `document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "aaa-edit-visit.md" ? [...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit") : null`)).toBe(true);
      expect(await watchPage.until(`[...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Done") && document.querySelector("iframe.app-frame") !== null && document.querySelector(".banner.failure") === null`)).toBe(true);
      await watchPage.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origVisitFetch = orig;
        window.__releaseVisitAtom = null;
        window.__visitAtomCalls = 0;
        window.fetch = (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const m = (init?.method ?? "GET").toUpperCase();
          if (m === "GET" && u.endsWith(${JSON.stringify(`/api/v1/atoms/${editVisitVictim}`)})) {
            window.__visitAtomCalls++;
            if (window.__visitAtomCalls === 1) {
              return new Promise(resolve => { window.__releaseVisitAtom = () => resolve(orig(input, init)); });
            }
          }
          return orig(input, init);
        };
      })()`);
      expect((await watchAsk("DELETE", `/api/v1/atoms/${editVisitVictim}`)).status).toBe(200);
      expect(await watchPage.until(`typeof window.__releaseVisitAtom === "function"`)).toBe(true);
      // Bump visit on the exact same open folder/file/app (popstate at /atoms/<notes> does not refetch the file itself).
      expect(await watchPage.evaluate<string>(`location.pathname`)).toBe(`/atoms/${watchNotes}`);
      await watchPage.evaluate(`window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }))`);
      await nextFrames(watchPage, 2);
      await watchPage.evaluate(`window.__releaseVisitAtom()`);
      expect(await watchPage.until(`window.__visitAtomCalls >= 2 && (document.querySelector(".banner.failure")?.textContent ?? "").includes("This file was deleted. Copy your text before leaving.")`)).toBe(true);
      await watchPage.evaluate(`window.fetch = window.__origVisitFetch; delete window.__origVisitFetch;`);

      // 4. Local Move to Bin via Inspector moves choice to surviving neighbour and shows Undo toast.
      const localVictimRes = await watchAsk("POST", "/api/v1/atoms", { parent_id: watchNotes, doc: { name: "aaa-local-victim.md", type: "atom.file.markdown", text: "local" } });
      expect(localVictimRes.status).toBe(201);
      const localVictim = localVictimRes.body.id as Id;
      await watchPage.go(`${origin}/atoms/${watchNotes}`);
      expect(await watchPage.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "aaa-local-victim.md")`)).toBe(true);
      await watchPage.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "aaa-local-victim.md").click()`);
      expect(await watchPage.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "aaa-local-victim.md"`)).toBe(true);
      await watchPage.evaluate(`document.querySelector('.top-bar button[aria-label="Info"]').click()`);
      expect(await clickWhen(watchPage, `document.querySelector('[data-live-id="inspector:actions"]')`)).toBe(true);
      expect(await clickWhen(watchPage, `[...document.querySelectorAll(".atom-menu-item")].find(r => r.textContent?.includes("Move to Bin"))`)).toBe(true);
      expect(await watchPage.until(`document.querySelector(".bin-toast .bin-toast-undo") !== null && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() !== "aaa-local-victim.md" && document.querySelector('[role="treeitem"].selected') !== null`)).toBe(true);
      expect(await k.get(localVictim)).toBeNull();
    } finally {
      await watchPage.close();
      await k.remove(watchDir).catch(() => {});
      await k.remove(watchAuthMemberId).catch(() => {});
      await k.remove(watchUserId).catch(() => {});
    }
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
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "md-000.md" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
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
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "md-040.md"`)).toBe(true);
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
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === ${JSON.stringify(targetName)} && window.__openCount > ${beforeOpens} && document.querySelector("iframe.app-frame") !== null && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(prevSrc)}`)).toBe(true);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    // Includes the 60 ms rest, the /open round trip and the frame's mount. The middle one of 15: one pause of the machine is not the shell's.
    expect(samples[7]!).toBeLessThan(400);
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
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n098.txt"`)).toBe(true);
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n099.txt"`)).toBe(true);
    await key("ArrowDown", "ArrowDown", 40);
    // Must load page 2 and land directly on n100.txt — never jump over n100..n119 onto BetaSibling!
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n100.txt"`)).toBe(true);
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
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "aaa-live-read.txt" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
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
    // mouse-at: any place inside the frame will do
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
    await pressMouse(page!, `document.querySelector('.segmented-btn[data-view="list"]')`);
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(ids.md1)}`)).toBe(true);
    await key("ArrowDown", "ArrowDown", 40);
    expect(await page!.until(`document.querySelector(".atoms-list-row.selected .list-name-text")?.textContent?.trim() === "beta.md"`)).toBe(true);

    // 2. Back to Columns via mouse click -> focus lands on beta.md; pressing Space opens Explorer with focus on beta.md!
    await pressMouse(page!, `document.querySelector('.segmented-btn[data-view="columns"]')`);
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-col-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);
    // With a file chosen in Columns and Info open, the inspector keeps its actions plain (only the bar's New is filled).
    expect(await page!.evaluate<{ infoPrimary: number; barNew: number }>(`(() => ({
      infoPrimary: document.querySelectorAll(".inspector-open .button.primary").length,
      barNew: document.querySelectorAll(".top-bar .atoms-new-btn").length,
    }))()`)).toEqual({ infoPrimary: 0, barNew: 1 });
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
    await pressMouse(page!, `document.querySelector('.segmented-btn[data-view="columns"]')`);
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
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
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
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(r => r.textContent?.includes("Show system atoms"))`)).toBe(true);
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
    await pressMouse(page!, `document.querySelector('.segmented-btn[data-view="list"]')`);
    expect(await page!.until(`document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);
    await key("Enter", "Enter", 13);
    expect(await page!.until(`document.querySelector(".open-surface") !== null && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector(".explorer-back").click()`);
    expect(await page!.until(`document.querySelector(".atoms-list-grid") !== null && document.querySelector("iframe.app-frame") === null && document.activeElement?.getAttribute?.("data-list-id") === ${JSON.stringify(ids.md2)}`)).toBe(true);

    // 5. Activating a view button with the keyboard keeps focus on that button (radio-group behavior).
    await page!.evaluate(`document.querySelector('.segmented-btn[data-view="tiles"]').focus()`);
    await key("Enter", "Enter", 13);
    expect(await page!.until(`document.querySelector(".atoms-tiles-pane") !== null && document.activeElement?.getAttribute?.("data-view") === "tiles"`)).toBe(true);

    // 6. Folder "Show source" lives inside Info -> "More" disclosure (not exposed before expanding More).
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "Subfolder").click()`);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Subfolder" && document.querySelector(".explorer-folder-pane") !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector('.top-bar button[aria-label="Info"]').click()`);
    expect(await page!.until(`document.querySelector(".atoms-info-pane .inspector-more-part button") !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`!document.querySelector(".atoms-info-pane .source-part")`)).toBe(true);
    await page!.evaluate(`document.querySelector(".atoms-info-pane .inspector-more-part button").click()`);
    expect(await page!.until(`document.querySelector(".atoms-info-pane .inspector-more-part .source-part button")?.textContent === "Show source"`)).toBe(true);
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
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "deep1.txt"`)).toBe(true);
      await page!.reload();
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(deep1Id)}`)).toBe(true);
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(deep2Id)} && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "deep2.txt"`)).toBe(true);

      // (b) Explorer: folder (AA-Nest) is the place with nothing chosen, reload -> focus lands on AA-Nest's own row,
      //     and ArrowDown moves choice into AA-Nest's first child (EmptySub)!
      await page!.go(`${origin}/atoms/${nestId}`);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(nestId)}`)).toBe(true);
      await page!.reload();
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(nestId)}`)).toBe(true);
      await key("ArrowDown", "ArrowDown", 40);
      expect(await page!.until(`document.activeElement?.getAttribute?.("data-tree-id") === ${JSON.stringify(emptySubId)} && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "EmptySub"`)).toBe(true);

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

    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
    await checkRowHeightParity(".atoms-list-grid", ".vlist-item");

    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="columns"]')`)).toBe(true);
    await checkRowHeightParity(".column.last .col-vlist", ".vlist-item");

    // 3. Tablet (1112x834 touch): Explorer and List row-height parity.
    await setViewport(1112, 834, { touch: true });
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
    await checkRowHeightParity(".explorer-tree", ".vlist-item");

    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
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
    await page!.evaluate(`localStorage.removeItem("atom.side-bar")`);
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

    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="columns"]')`)).toBe(true);
    expect(await page!.until(`window.__prefsPuts.length === 1`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.segmented-btn[data-view="explorer"].active') !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.segmented-btn[data-view="tiles"].active') !== null`)).toBe(true);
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
    expect(await page!.until(`document.querySelector('.segmented-btn[data-view="list"]') !== null`)).toBe(true);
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
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
    expect(await page!.until(`window.__putInFlight === 1`)).toBe(true);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".atoms-list-grid") !== null`)).toBe(true);
    expect((await adminAsk("GET", prefsUrl)).body.atoms_view).toBe("list");

    // Two choices: first PUT held (`tiles`), second queued (`columns`) -> merged keepalive persists `columns`.
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector('.segmented-btn[data-view="tiles"]') !== null`)).toBe(true);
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
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`window.__putInFlight2 === 1`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="columns"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.segmented-btn[data-view="columns"].active') !== null`)).toBe(true);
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

  test("UX5, PA3: held /can/atom.create keeps view switch and phone Search still, then closes up when refused", async () => {
    const parentBox = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "StillBarBox", type: "atom.folder" } })).id;
    const allowBox = (await atom!.kernel.create({ parent_id: parentBox, doc: { name: "AllowFolder", type: "atom.folder" } })).id;
    const denyBox = (await atom!.kernel.create({ parent_id: parentBox, doc: { name: "DenyFolder", type: "atom.folder" } })).id;
    const phoneBox = (await atom!.kernel.create({ parent_id: parentBox, doc: { name: "PhoneAllow", type: "atom.folder" } })).id;
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

    // Desktop 1280×800: hold /can/atom.create for AllowFolder -> view switch stays at the exact same x before and after release.
    await setViewport(1280, 800, { touch: false });
    await page!.go(`${origin}/atoms/${parentBox}`);
    expect(await page!.until(`document.querySelector('[data-list-id="${allowBox}"]') !== null`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__origCanFetch = window.fetch.bind(window);
      window.__heldResolvers = [];
      window.__denyNext = false;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/can/atom.create")) {
          const res = await window.__origCanFetch(input, init);
          await new Promise(resolve => window.__heldResolvers.push(resolve));
          if (window.__denyNext) {
            return new Response(JSON.stringify({ "atom.create": false }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return res;
        }
        return window.__origCanFetch(input, init);
      };
    })()`);
    try {
      await page!.evaluate(`(() => {
        const row = document.querySelector('[data-list-id="${allowBox}"]');
        row?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      })()`);
      expect(await page!.until(`window.__heldResolvers.length >= 1 && document.querySelector('.atoms-new-placeholder') !== null`)).toBe(true);
      const beforeX = await page!.evaluate<{ left: number; right: number }>(`(() => {
        const r = document.querySelector('.segmented').getBoundingClientRect();
        return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10 };
      })()`);
      await page!.evaluate(`window.__heldResolvers.splice(0).forEach(fn => fn())`);
      expect(await page!.until(`document.querySelector('button.atoms-new-btn[aria-label="New"]') !== null && document.querySelector('.atoms-new-placeholder') === null`)).toBe(true);
      const afterX = await page!.evaluate<{ left: number; right: number }>(`(() => {
        const r = document.querySelector('.segmented').getBoundingClientRect();
        return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10 };
      })()`);
      expect(afterX).toEqual(beforeX);

      // Refusal closes up the reserved slot once answered (navigate via breadcrumb so fetch hook stays live).
      expect(await clickWhen(page!, `[...document.querySelectorAll('.crumbs .crumb')].find(b => b.textContent.trim() === "StillBarBox")`)).toBe(true);
      expect(await page!.until(`document.querySelector('[data-list-id="${denyBox}"]') !== null`)).toBe(true);
      await page!.evaluate(`window.__denyNext = true;`);
      await page!.evaluate(`(() => {
        const row = document.querySelector('[data-list-id="${denyBox}"]');
        row?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      })()`);
      expect(await page!.until(`window.__heldResolvers.length >= 1 && document.querySelector('.atoms-new-placeholder') !== null`)).toBe(true);
      await page!.evaluate(`window.__heldResolvers.splice(0).forEach(fn => fn())`);
      expect(await page!.until(`document.querySelector('.atoms-new-placeholder') === null && document.querySelector('button.atoms-new-btn[aria-label="New"]') === null`)).toBe(true);

      // Phone 390×844: hold /can/atom.create for PhoneAllow -> Search button stays at the exact same x.
      expect(await clickWhen(page!, `[...document.querySelectorAll('.crumbs .crumb')].find(b => b.textContent.trim() === "StillBarBox")`)).toBe(true);
      expect(await page!.until(`document.querySelector('[data-list-id="${phoneBox}"]') !== null`)).toBe(true);
      await setViewport(390, 844, { touch: true });
      await page!.evaluate(`window.__denyNext = false;`);
      expect(await page!.until(`document.querySelector(".atoms-phone-list") !== null`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.atoms-phone-list [data-live-id="${phoneBox}"]')`)).toBe(true);
      expect(await page!.until(`window.__heldResolvers.length >= 1 && document.querySelector('.atoms-new-placeholder') !== null`)).toBe(true);
      const phoneBeforeX = await page!.evaluate<number>(`Math.round(document.querySelector('.top-bar button[aria-label="Search"]').getBoundingClientRect().left * 10) / 10`);
      await page!.evaluate(`window.__heldResolvers.splice(0).forEach(fn => fn())`);
      expect(await page!.until(`document.querySelector('.top-bar button[aria-label="New"]') !== null && document.querySelector('.atoms-new-placeholder') === null`)).toBe(true);
      const phoneAfterX = await page!.evaluate<number>(`Math.round(document.querySelector('.top-bar button[aria-label="Search"]').getBoundingClientRect().left * 10) / 10`);
      expect(phoneAfterX).toBe(phoneBeforeX);
    } finally {
      await page!.evaluate(`if (window.__origCanFetch) { window.fetch = window.__origCanFetch; delete window.__origCanFetch; } delete window.__heldResolvers; delete window.__denyNext;`);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("UX5: view switch stays mounted while switching between Atoms views", async () => {
    await setViewport(1280, 800, { touch: false });
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector('.segmented') !== null`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__switchVanished = false;
      window.__switchObs = new MutationObserver(() => {
        if (!document.querySelector('.segmented')) window.__switchVanished = true;
      });
      window.__switchObs.observe(document.body, { childList: true, subtree: true });
    })()`);
    try {
      expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="tiles"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.atoms-tiles-pane') !== null`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="columns"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.atoms-columns') !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`window.__switchVanished`)).toBe(false);
    } finally {
      await page!.evaluate(`window.__switchObs?.disconnect(); delete window.__switchObs; delete window.__switchVanished;`);
    }
  }, 60_000);

  test("Explorer focus with tree folded away: auto-folded reload and entering/leaving Focus keep focus on the title", async () => {
    await setViewport(1280, 800);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector(".tree-name")?.textContent?.trim() === "alpha.md")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md"`)).toBe(true);

    // Narrow viewport (720x800) auto-folds the tree on reload: focus lands on the title heading, not body.
    await setViewport(720, 800);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md"`)).toBe(true);
    expect(await page!.until(`!document.querySelector(".explorer-tree-pane")`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.matches("h1.top-bar-title") === true`, { label: "auto-folded reload focuses title" });

    // Restore wide viewport for manual fold + Focus enter/leave checks.
    await setViewport(1280, 800);
    expect(await page!.until(`document.querySelector(".explorer-tree-pane") !== null`)).toBe(true);

    // Fold the tree away so no row is visible.
    expect(await clickWhen(page!, `document.querySelector("[data-tree-toggle]")`)).toBe(true);
    expect(await page!.until(`!document.querySelector(".explorer-tree-pane")`)).toBe(true);

    // Enter Focus and leave Focus with the tree folded: focus stays on the title, never body.
    expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-bar-actions .button.quiet")].find(b => b.textContent?.trim() === "Focus")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.matches("h1.focus-title, .focus-title-btn, h1.top-bar-title") === true`, { label: "entering Focus with tree folded focuses title" });

    expect(await clickWhen(page!, `[...document.querySelectorAll(".focus-desk button")].find(b => b.textContent?.trim() === "Leave Focus")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".focus-desk.focus-on") === null`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.matches("h1.top-bar-title") === true`, { label: "leaving Focus with tree folded focuses title" });

    // Restore tree open for later runs.
    await clickWhen(page!, `document.querySelector("[data-tree-toggle]")`);
  }, 45_000);

  test("Explorer folder rows open directly without selection, restore menu focus, handle double-click once, and move focus to tree or title", async () => {
    await setViewport(1280, 800, { touch: false });
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length >= 3`)).toBe(true);

    // No aria-selected / selected class on Explorer folder rows.
    expect(await page!.evaluate<number>(`document.querySelectorAll('.explorer-folder-pane .atoms-list-row[aria-selected="true"], .explorer-folder-pane .atoms-list-row.selected').length`)).toBe(0);

    // "…" menu + Escape returns focus to "…" and does not open the row.
    const alphaDots = `[...document.querySelectorAll('.explorer-folder-pane .atoms-list-row')].find(r => r.textContent?.includes("alpha.md"))?.querySelector(".row-dots-btn")`;
    expect(await clickWhen(page!, alphaDots)).toBe(true);
    expect(await page!.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`document.querySelector(".atom-menu") === null`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() ?? ""`)).toBe("Notes");
    await expectFocus(page!, `document.activeElement === (${alphaDots})`, { label: "Escape from folder row menu restores focus to dots button" });

    // Right-click menu + Escape returns focus to the row and does not open it.
    await page!.evaluate(`(() => {
      const row = [...document.querySelectorAll('.explorer-folder-pane .atoms-list-row')].find(r => r.textContent?.includes("beta.md"));
      row.focus();
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 10 }));
    })()`);
    expect(await page!.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
    await key("Escape", "Escape", 27);
    expect(await page!.until(`document.querySelector(".atom-menu") === null`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() ?? ""`)).toBe("Notes");
    await expectFocus(page!, `document.activeElement?.textContent?.includes("beta.md") === true && document.activeElement?.classList.contains("atoms-list-row")`, { label: "Escape from context menu restores focus to row" });

    // Double-click on a subfolder via two real mouse presses at one point (waiting for child rows between press 1 and 2) opens 1 level only.
    const subPt = await page!.evaluate<{ x: number; y: number }>(`(() => {
      const row = [...document.querySelectorAll('.explorer-folder-pane .atoms-list-row')].find(r => r.textContent?.includes("Subfolder"));
      const r = row.getBoundingClientRect();
      return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) };
    })()`);
    // mouse-at: intentionally pressing the exact same coordinates to verify the second click of a double-click cannot open the child row that replaces Subfolder
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: subPt.x, y: subPt.y, button: "left", buttons: 1, clickCount: 1 });
    // mouse-at: matching release at same point
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: subPt.x, y: subPt.y, button: "left", buttons: 0, clickCount: 1 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Subfolder" && [...document.querySelectorAll(".explorer-folder-pane .list-name-text")].some(e => e.textContent?.trim() === "nested.md")`)).toBe(true);
    // mouse-at: second click of double-click at same coordinates while nested.md is now drawn there
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: subPt.x, y: subPt.y, button: "left", buttons: 1, clickCount: 2 });
    // mouse-at: matching release for second click
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: subPt.x, y: subPt.y, button: "left", buttons: 0, clickCount: 2 });
    await nextFrames(page!, 2);
    expect(await page!.evaluate<string>(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() ?? ""`)).toBe("Subfolder");
    await expectFocus(page!, `document.activeElement?.matches('[role="treeitem"]') === true && document.activeElement?.textContent?.includes("Subfolder") === true`, { label: "double-click leaves focus on tree row" });
    await key("ArrowDown", "ArrowDown", 40);
    await expectFocus(page!, `document.activeElement?.matches('[role="treeitem"]') === true && document.activeElement?.textContent?.includes("nested.md") === true`, { label: "ArrowDown works in tree after double-click" });

    // Back returns from the opened folder row step back to Notes (history pushed by folder row open).
    await page!.evaluate(`history.back()`);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Notes"`)).toBe(true);

    // Go back to Notes; press row by mouse focus + Enter moves focus to tree row and arrow moves to next.
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length >= 3 && [...document.querySelectorAll('[role="treeitem"]')].some(r => r.textContent?.includes("alpha.md"))`)).toBe(true);
    await page!.evaluate(`(() => {
      const row = [...document.querySelectorAll('.explorer-folder-pane .atoms-list-row')].find(r => r.textContent?.includes("alpha.md"));
      row.focus();
    })()`);
    await key("Enter", "Enter", 13);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md"`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.matches('[role="treeitem"]') === true && document.activeElement?.textContent?.includes("alpha.md") === true`, { label: "Enter on folder row moves focus to tree row" });
    await key("ArrowDown", "ArrowDown", 40);
    await expectFocus(page!, `document.activeElement?.matches('[role="treeitem"]') === true && document.activeElement?.textContent?.includes("beta.md") === true`, { label: "ArrowDown moves from focused tree row to next" });

    // Space on folder row with tree folded away moves focus to .top-bar-title.
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector("[data-tree-toggle]") !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector("[data-tree-toggle]")`)).toBe(true);
    expect(await page!.until(`!document.querySelector(".explorer-tree-pane") && document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length >= 3`)).toBe(true);
    await page!.evaluate(`(() => {
      const row = [...document.querySelectorAll('.explorer-folder-pane .atoms-list-row')].find(r => r.textContent?.includes("beta.md"));
      row.focus();
    })()`);
    await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " ", unmodifiedText: " " });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "beta.md"`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.matches("h1.top-bar-title") === true`, { label: "Space with tree folded focuses title" });

    // UX4: the same, before the view just come back to has given its own focus: the new title has it.
    await openBeforeLateFocus("beta.md", " ");
    await expectFocus(page!, `document.activeElement?.matches("h1.top-bar-title") === true && document.activeElement.textContent?.trim() === "beta.md"`, { label: "Space before a late focus wish focuses title" });

    // Restore tree open.
    await clickWhen(page!, `document.querySelector("[data-tree-toggle]")`);
  }, 60_000);

  test("List: a folder entered before the view come back to has given its own focus takes the focus to its first row (UX4)", async () => {
    await setViewport(1280, 800, { touch: false });
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    const subRow = `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent?.includes("Subfolder"))`;
    expect(await page!.until(`${subRow} !== undefined`)).toBe(true);
    await page!.evaluate(`${subRow}.focus()`);
    await key("Enter", "Enter", 13);
    const nested = `document.activeElement?.matches(".atoms-list-row") === true && document.activeElement.textContent?.includes("nested.md") === true`;
    await expectFocus(page!, nested, { label: "Enter on a folder focuses its first row" });
    await openBeforeLateFocus("Subfolder", "Enter");
    await expectFocus(page!, nested, { label: "Enter before a late focus wish focuses the folder's first row" });
  }, 45_000);

  test("List view keeps a dedicated 44px touch actions column visible when Kind hides at narrow widths", async () => {
    await setViewport(720, 800, { touch: true });
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelectorAll(".atoms-list-row .row-dots-btn").length >= 3`)).toBe(true);
    const check = await page!.evaluate<{ kindHidden: boolean; opacity: string; w: number; h: number }>(`(() => {
      const row = document.querySelector(".atoms-list-row");
      const kind = row.querySelector(".col-kind");
      const btn = row.querySelector(".row-dots-btn");
      const r = btn.getBoundingClientRect();
      return {
        kindHidden: getComputedStyle(kind).display === "none",
        opacity: getComputedStyle(btn).opacity,
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    })()`);
    expect(check.kindHidden).toBe(true);
    expect(check.opacity).toBe("1");
    expect(check.w).toBeGreaterThanOrEqual(44);
    expect(check.h).toBeGreaterThanOrEqual(44);
    expect(await clickWhen(page!, `document.querySelector(".atoms-list-row .row-dots-btn")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
    await key("Escape", "Escape", 27);
    await setViewport(1280, 800, { touch: false });
  }, 45_000);

  test("Bar separator preserves spaces and narrow 820px bar keeps file name >= 8rem without overlapping Edit", async () => {
    const longName = "alexandra.christopher.montgomery.long@atom.example";
    const longUser = (await atom!.kernel.create({ parent_id: (await atom!.kernel.byUrn("users"))!.id, doc: { name: longName, type: "atom.user" } })).id;
    const longFile = (
      await atom!.kernel.create(
        { parent_id: ids.notes!, doc: { name: "quarterly-notes.md", type: "atom.file.markdown", text: "Hello" } },
        longUser,
      )
    ).id;
    try {
      await setViewport(1440, 900, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      // Short last crumb sits right next to its "›" separator at 1440 (no centred gap from min-width).
      await page!.go(`${origin}/atoms/${ids.sub}`);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Subfolder" && document.querySelectorAll(".crumbs .crumb-gap").length > 0`)).toBe(true);
      const shortGap = await page!.evaluate<number>(`(() => {
        const gaps = document.querySelectorAll(".crumbs .crumb-gap");
        const sep = gaps[gaps.length - 1];
        const last = document.querySelector(".crumbs .crumb-last");
        const range = document.createRange();
        range.selectNodeContents(last);
        return Math.round(range.getBoundingClientRect().left - sep.getBoundingClientRect().right);
      })()`);
      expect(shortGap).toBeLessThanOrEqual(16);

      await page!.go(`${origin}/atoms/${longFile}`);
      expect(await page!.until(`document.querySelector(".atoms-bar-sep") !== null && document.querySelector(".atoms-bar-by")?.textContent?.includes("alexandra")`)).toBe(true);
      expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".atoms-bar-sep")).whiteSpace`)).toBe("pre");
      const wideGeo = await page!.evaluate<{ overlap: boolean }>(`(() => {
        const meta = document.querySelector(".atoms-bar-meta");
        const edit = document.querySelector(".atoms-bar-actions .explorer-action-btn");
        if (!meta || !edit) return { overlap: false };
        const mr = meta.getBoundingClientRect();
        const er = edit.getBoundingClientRect();
        return { overlap: mr.width > 0 && mr.right > er.left + 0.5 && mr.left < er.right - 0.5 };
      })()`);
      expect(wideGeo.overlap).toBe(false);

      await setViewport(820, 1180, { touch: false });
      for (const path of [`/atoms/${longFile}`, `/atoms/${ids.notes!}`]) {
        await page!.go(`${origin}${path}`);
        if (path.endsWith(ids.notes!)) {
          expect(await clickWhen(page!, `[...document.querySelectorAll(".explorer-folder-pane .atoms-list-row")].find(r => r.textContent?.includes("quarterly-notes.md"))`)).toBe(true);
        }
        expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "quarterly-notes.md" && document.querySelector(".crumbs .crumb-last").getBoundingClientRect().width >= 127 && document.querySelector(".atoms-bar-actions .explorer-action-btn") !== null`)).toBe(true);
        await nextFrames(page!, 2);
        const geo = await page!.evaluate<{ nameW: number; overlap: boolean }>(`(() => {
          const name = document.querySelector(".crumbs .crumb-last");
          const meta = document.querySelector(".atoms-bar-meta");
          const edit = document.querySelector(".atoms-bar-actions .explorer-action-btn");
          const nr = name.getBoundingClientRect();
          const mr = meta ? meta.getBoundingClientRect() : null;
          const er = edit.getBoundingClientRect();
          const overlap = Boolean(mr && mr.width > 0 && mr.right > er.left + 0.5 && mr.left < er.right - 0.5);
          return { nameW: nr.width, overlap };
        })()`);
        expect(geo.nameW).toBeGreaterThanOrEqual(127);
        expect(geo.overlap).toBe(false);
      }

      // Narrow desktop widths 701, 744, 768, 800: crumbs end before Edit begins (by link and in Explorer).
      for (const w of [701, 744, 768, 800]) {
        await setViewport(w, 800, { touch: false });
        for (const path of [`/atoms/${longFile}`, `/atoms/${ids.notes!}`]) {
          await page!.go(`${origin}${path}`);
          if (path.endsWith(ids.notes!)) {
            expect(await clickWhen(page!, `[...document.querySelectorAll(".explorer-folder-pane .atoms-list-row")].find(r => r.textContent?.includes("quarterly-notes.md"))`)).toBe(true);
          }
          expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "quarterly-notes.md" && document.querySelector(".atoms-bar-actions .explorer-action-btn") !== null && document.querySelector(".crumbs-host") !== null`)).toBe(true);
          expect(await page!.until(`(() => {
            const host = document.querySelector(".crumbs-host");
            const meta = document.querySelector(".atoms-bar-meta");
            const edit = document.querySelector(".atoms-bar-actions .explorer-action-btn");
            if (!host || !edit) return false;
            const er = edit.getBoundingClientRect();
            const hr = host.getBoundingClientRect();
            const mr = meta ? meta.getBoundingClientRect() : null;
            return hr.right <= er.left + 0.5 && !(mr && mr.width > 0 && mr.right > er.left + 0.5 && mr.left < er.right - 0.5);
          })()`)).toBe(true);
          const barCheck = await page!.evaluate<{ overlap: boolean; moreVisible: boolean; lastW: number }>(`(() => {
            const host = document.querySelector(".crumbs-host");
            const meta = document.querySelector(".atoms-bar-meta");
            const edit = document.querySelector(".atoms-bar-actions .explorer-action-btn");
            const last = document.querySelector(".crumbs .crumb-last");
            const er = edit.getBoundingClientRect();
            const hr = host.getBoundingClientRect();
            const mr = meta ? meta.getBoundingClientRect() : null;
            const overlap = hr.right > er.left + 0.5 || Boolean(mr && mr.width > 0 && mr.right > er.left + 0.5 && mr.left < er.right - 0.5);
            return { overlap, moreVisible: Boolean(document.querySelector(".crumbs .crumb-more")), lastW: last.getBoundingClientRect().width };
          })()`);
          expect([w, path.endsWith(longFile) ? "link" : "explorer", barCheck.overlap]).toEqual([w, path.endsWith(longFile) ? "link" : "explorer", false]);
          expect(barCheck.lastW).toBeGreaterThan(0);
        }
      }

      // UX10: in the wide bar, where another person's name has no room, the time goes with it: alone it would say "You".
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await setViewport(1280, 800, { touch: false });
      await page!.go(`${origin}/atoms/${longFile}`);
      expect(await page!.until(`document.querySelector(".open-surface") !== null && document.querySelector('.explorer-action-btn[data-edit-action="edit"]') !== null`)).toBe(true);
      await nextFrames(page!, 3);
      expect(await page!.evaluate<string[]>(`[...document.querySelectorAll(".atoms-bar-when, .atoms-bar-by")].filter(e => e.getBoundingClientRect().width > 0 && getComputedStyle(e).visibility !== "hidden").map(e => e.textContent)`)).toEqual([]);

      // Explicitly verify omitMoreWhenTight hides "…" at 701px on the tighter Open surface (List view).
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await setViewport(701, 800, { touch: false });
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${longFile}`);
      expect(await page!.until(`document.querySelector(".open-surface") !== null && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "quarterly-notes.md"`)).toBe(true);
      // How much room is left there depends on the machine's font, so the path is given its room: "…" stands only where 8rem are left for the name.
      const pathGiven = (rem: number) =>
        page!.evaluate(`document.querySelector(".atoms-bar-lead .crumbs-host").style.cssText = "flex: none; max-width: none; width: ${rem}rem"`);
      await pathGiven(10);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-more") === null`)).toBe(true);
      await pathGiven(14);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-more") !== null && document.querySelector(".crumbs .crumb-last").getBoundingClientRect().width >= 127`)).toBe(true);
      await pathGiven(10);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-more") === null`)).toBe(true);
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

      // At 1100px with a long author name, the change time is never clipped.
      await setViewport(1100, 800, { touch: false });
      await page!.go(`${origin}/atoms/${longFile}`);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "quarterly-notes.md"`)).toBe(true);
      await nextFrames(page!, 2);
      const timeClipped = await page!.evaluate<boolean>(`(() => {
        const when = document.querySelector(".atoms-bar-when");
        const meta = document.querySelector(".atoms-bar-meta");
        if (!when || !meta) return false;
        return when.scrollWidth > when.clientWidth + 0.5 || when.getBoundingClientRect().right > meta.getBoundingClientRect().right + 0.5;
      })()`);
      expect(timeClipped).toBe(false);
    } finally {
      await leaveAndRemove(longFile, longUser);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("binning rows in Explorer folder pane keeps focus in the pane, never takes the open folder, and Undo restores focus to the row", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "BinSafeDir", type: "atom.folder" } })).id;
    const f1 = (await atom!.kernel.create({ parent_id: dir, doc: { name: "bin-1.txt", type: "atom.file.text", text: "1" } })).id;
    const f2 = (await atom!.kernel.create({ parent_id: dir, doc: { name: "bin-2.txt", type: "atom.file.text", text: "2" } })).id;
    const f3 = (await atom!.kernel.create({ parent_id: dir, doc: { name: "bin-3.txt", type: "atom.file.text", text: "3" } })).id;
    const f4 = (await atom!.kernel.create({ parent_id: dir, doc: { name: "bin-4.txt", type: "atom.file.text", text: "4" } })).id;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms`);
      expect(await clickWhen(page!, `[...document.querySelectorAll('[role="treeitem"]')].find(r => r.textContent?.includes("BinSafeDir"))`)).toBe(true);
      expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length === 4`)).toBe(true);

      // Bin two files by key > 550 ms apart: the parent folder MUST survive and focus must stay inside .explorer-folder-pane.
      await page!.evaluate(`document.querySelector('.explorer-folder-pane .atoms-list-row[data-list-id="${f1}"]').focus()`);
      // timer-wait: past the 500 ms guard
      await Bun.sleep(600);
      await pressBinKey();
      expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length === 3`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.closest(".explorer-folder-pane") !== null`, { label: "first bin keeps focus in folder pane" });

      // timer-wait: past the 500 ms guard
      await Bun.sleep(600);
      await pressBinKey();
      expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length === 2`)).toBe(true);
      expect(await atom!.kernel.get(dir)).not.toBeNull();
      expect(await atom!.kernel.get(f1)).toBeNull();
      expect(await atom!.kernel.get(f2)).toBeNull();
      expect(await atom!.kernel.get(f3)).not.toBeNull();

      // Undo the second bin: restored row returns and takes focus inside .explorer-folder-pane.
      expect(await clickWhen(page!, `[...document.querySelectorAll(".bin-toast button")].find(b => b.textContent?.trim() === "Undo")`)).toBe(true);
      expect(await page!.until(`document.querySelector('.explorer-folder-pane .atoms-list-row[data-list-id="${f2}"]') !== null`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.closest(".explorer-folder-pane") !== null && document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(f2)}`, { label: "Undo focuses restored row in folder pane" });

      // Bin via "…" menu on f2 and f4 (f3 goes by key): folder survives, and emptying the folder focuses .explorer-folder-pane (never tree).
      for (const id of [f2, f4]) {
        await pressMouse(page!, `document.querySelector('.explorer-folder-pane .atoms-list-row[data-list-id="${id}"] .row-dots-btn')`);
        await pressMouse(page!, `[...document.querySelectorAll(".atom-menu .atom-menu-item")].find(i => i.textContent?.includes("Move to Bin"))`);
        expect(await page!.until(`document.querySelector('.explorer-folder-pane .atoms-list-row[data-list-id="${id}"]') === null`)).toBe(true);
        if (id === f4) break;
        // With the mouse, the neighbour takes the focus and it is not drawn: the Bin key does not take what nobody sees.
        await expectFocus(page!, `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(f3)} && !document.activeElement.matches(":focus-visible")`, { label: "the neighbour takes the focus, not drawn" });
        // timer-wait: past the 500 ms guard
        await Bun.sleep(550);
        // Both Bin keys, on every machine: `⌘⌫` first, then `Delete`, which makes the browser draw the focus before the page hears the key.
        for (const platform of ["MacIntel", "Linux x86_64"]) {
          await page!.evaluate(`Object.defineProperty(navigator, "platform", { configurable: true, get: () => ${JSON.stringify(platform)} })`);
          await pressBinKey();
          // timer-wait: confirm the Bin key does not take a row whose focus is not drawn
          await Bun.sleep(120);
          expect([platform, (await atom!.kernel.get(f3)) !== null]).toEqual([platform, true]);
        }
        // Now the focus is drawn, and the same key takes the row.
        await expectFocus(page!, `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(f3)} && document.activeElement.matches(":focus-visible")`, { label: "the key that took nothing drew the focus" });
        await pressBinKey();
        expect(await page!.until(`document.querySelector('.explorer-folder-pane .atoms-list-row[data-list-id="${f3}"]') === null`)).toBe(true);
        expect(await atom!.kernel.get(f3)).toBeNull();
        await page!.evaluate(`delete navigator.platform`);
        await expectFocus(page!, `document.activeElement?.getAttribute("data-list-id") === ${JSON.stringify(f4)}`, { label: "the next row takes the focus" });
      }
      expect(await atom!.kernel.get(dir)).not.toBeNull();
      await expectFocus(page!, `document.activeElement?.classList.contains("explorer-folder-pane") === true`, { label: "emptying folder pane focuses pane itself" });
    } finally {
      await leaveAndRemove(dir);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("opening folder row clears tree multi-selection; Back with tree folded focuses title; Alt+Arrow moves tree focus only when in tree", async () => {
    // 1. Multi-selection in tree beside open folder is cleared when opening a row from folder pane.
    await setViewport(1280, 800, { touch: false });
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length >= 3 && [...document.querySelectorAll('[role="treeitem"]')].some(r => r.textContent?.includes("alpha.md"))`)).toBe(true);
    await page!.evaluate(`(() => {
      const a = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.textContent?.includes("alpha.md"));
      const b = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.textContent?.includes("beta.md"));
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
    })()`);
    expect(await page!.until(`JSON.stringify([...document.querySelectorAll('[role="treeitem"][aria-selected="true"]')].map(e => e.getAttribute("data-tree-id")).sort()) === ${JSON.stringify(JSON.stringify([ids.md1!, ids.md2!].sort()))} && document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length >= 3`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll(".explorer-folder-pane .atoms-list-row")].find(r => r.textContent?.includes("alpha.md"))`)).toBe(true);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md"`)).toBe(true);
    expect(await page!.evaluate<number>(`document.querySelectorAll('[role="treeitem"][aria-selected="true"]').length`)).toBe(1);

    // 2. Alt+ArrowDown moves focus ring to next tree row when focus was in tree, leaves focus elsewhere when outside.
    await page!.evaluate(`[...document.querySelectorAll('[role="treeitem"]')].find(r => r.textContent?.includes("alpha.md")).focus()`);
    await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    await expectFocus(page!, `document.activeElement?.matches('[role="treeitem"]') === true && document.activeElement?.textContent?.includes("beta.md") === true`, { label: "Alt+ArrowDown moves tree focus when in tree" });
    await page!.evaluate(`document.querySelector("[data-tree-toggle]").focus()`);
    await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md"`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.hasAttribute("data-tree-toggle") === true`, { label: "Alt+ArrowUp leaves focus outside tree alone" });

    // 3. Back from Home to Explorer with tree folded manually (1440) and auto-folded (720) focuses title.
    for (const [w, h, manual] of [[1440, 900, true], [720, 800, false]] as const) {
      await setViewport(w, h, { touch: false });
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${ids.notes}`);
      if (manual) {
        expect(await clickWhen(page!, `[...document.querySelectorAll('[role="treeitem"]')].find(r => r.textContent?.includes("alpha.md"))`)).toBe(true);
        expect(await clickWhen(page!, `document.querySelector("[data-tree-toggle]")`)).toBe(true);
      } else {
        expect(await clickWhen(page!, `[...document.querySelectorAll(".explorer-folder-pane .atoms-list-row")].find(r => r.textContent?.includes("alpha.md"))`)).toBe(true);
      }
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md" && !document.querySelector(".explorer-tree-pane")`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll("nav a, nav button")].find(e => e.getAttribute("aria-label") === "Home" || e.textContent?.trim() === "Home")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      await page!.evaluate(`history.back()`);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "alpha.md" && !document.querySelector(".explorer-tree-pane")`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.matches("h1.top-bar-title") === true`, { label: `Back from Home with folded tree (${w}) focuses title` });
    }
    await setViewport(1280, 800, { touch: false });
  }, 60_000);

  test("long tree reload focuses off-screen target row; Columns Options offers Bin; crumbs menu closes on unfold and focuses title", async () => {
    // 1. Long tree reload on an off-screen row inside ids.sortable focuses that tree row (never body).
    await setViewport(1280, 800, { touch: false });
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/`);
    await page!.go(`${origin}/atoms/${ids.sortable}`);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Sortable"`)).toBe(true);
    await page!.evaluate(`history.replaceState({ ...(history.state || {}), chosen: ${JSON.stringify(ids.newest!)}, open: false }, "", location.pathname)`);
    await page!.reload();
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "zzz-newest.md"`)).toBe(true);
    await expectFocus(page!, `document.activeElement?.matches('[role="treeitem"]') === true && document.activeElement?.textContent?.includes("zzz-newest.md") === true`, { label: "long tree reload focuses off-screen target row" });

    // 2. Columns Options menu outside Focus offers Bin and opens /atoms/bin.
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelector(".atoms-columns") !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] button')].find(i => i.textContent?.trim() === "Bin")`)).toBe(true);
    expect(await page!.until(`location.pathname === "/atoms/bin"`)).toBe(true);

    // 3. Crumbs "…" menu closes when viewport widens and effectiveFold drops to 0, restoring focus to title.
    const unfoldFolder = await atom!.kernel.create({ parent_id: ids.notes!, doc: { name: "Very long planning folder name for crumbs unfold", type: "atom.folder" } });
    try {
      await setViewport(760, 800, { touch: false });
      await page!.go(`${origin}/atoms/${unfoldFolder.id}`);
      expect(await page!.until(`document.querySelector(".main .crumbs .crumb-more") !== null`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector(".main .crumbs .crumb-more")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
      await setViewport(1700, 800, { touch: false });
      expect(await page!.until(`document.querySelector(".main .crumbs .crumb-more") === null && document.querySelector(".atom-menu") === null`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.matches(".main .top-bar-title") === true`, { label: "crumbs unfold closes menu and focuses title" });
    } finally {
      await leaveAndRemove(unfoldFolder.id);
      await setViewport(1280, 800, { touch: false });
    }

    // 4. A delayed row menu never opens over an open Find dialog.
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.notes}`);
    expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .row-dots-btn").length >= 1`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__heldMenuResolvers = [];
      window.__origMenuFetch = window.fetch;
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (u.includes("/can/")) {
          return new Promise(resolve => {
            window.__heldMenuResolvers.push(() => resolve(window.__origMenuFetch(input, init)));
          });
        }
        return window.__origMenuFetch(input, init);
      };
    })()`);
    try {
      expect(await clickWhen(page!, `document.querySelector(".explorer-folder-pane .row-dots-btn")`)).toBe(true);
      expect(await page!.until(`window.__heldMenuResolvers.length > 0`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('button[aria-label="Search"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector(".find-box[role='dialog']") !== null`)).toBe(true);
      await page!.evaluate(`window.__heldMenuResolvers.splice(0).forEach(fn => fn())`);
      // timer-wait: confirm late menu response does not open popover over open dialog
      await Bun.sleep(150);
      expect(await page!.evaluate<boolean>(`document.querySelector(".atom-menu") === null`)).toBe(true);
    } finally {
      await page!.evaluate(`if (window.__origMenuFetch) { window.fetch = window.__origMenuFetch; delete window.__origMenuFetch; } delete window.__heldMenuResolvers;`);
    }

    // 5. An already-open + New menu closes immediately when Find (⌘K) opens.
    await key("Escape", "Escape", 27);
    expect(await page!.until(`document.querySelector(".find-box[role='dialog']") === null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="New"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
    await pressFindKey(page!);
    expect(await page!.until(`document.querySelector(".find-box[role='dialog']") !== null && document.querySelector(".atom-menu") === null`)).toBe(true);
    await key("Escape", "Escape", 27);
  }, 60_000);

  test("tree multi-select bin and remote last-child removal never focus an ancestor folder; 500 chosen lookup settles; held ancestor children keeps pane focus", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "AncSafeDir", type: "atom.folder" } })).id;
    const c1 = (await atom!.kernel.create({ parent_id: dir, doc: { name: "child-1.txt", type: "atom.file.text", text: "1" } })).id;
    const c2 = (await atom!.kernel.create({ parent_id: dir, doc: { name: "child-2.txt", type: "atom.file.text", text: "2" } })).id;
    const c3 = (await atom!.kernel.create({ parent_id: dir, doc: { name: "child-3.txt", type: "atom.file.text", text: "3" } })).id;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms`);
      expect(await clickWhen(page!, `document.querySelector('[data-tree-id="${dir}"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('[data-tree-id="${c1}"]') !== null && document.querySelector('[data-tree-id="${c3}"]') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const t1 = document.querySelector('[data-tree-id="${c1}"]');
        const t3 = document.querySelector('[data-tree-id="${c3}"]');
        t1.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
        t3.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
      })()`);
      expect(await page!.until(`JSON.stringify([...document.querySelectorAll('[role="treeitem"][aria-selected="true"]')].map(e => e.getAttribute("data-tree-id")).sort()) === ${JSON.stringify(JSON.stringify([c1, c2, c3].sort()))}`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-tree-id="${c1}"]').focus()`);
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      expect(await page!.until(`document.querySelector('[data-tree-id="${c1}"]') === null && document.querySelector('[data-tree-id="${c3}"]') === null`)).toBe(true);
      // Focus must land on the pane or title (never ancestor folder `dir`); pressing Bin again after guard must NOT delete `dir`.
      await expectFocus(page!, `document.activeElement?.matches(".explorer-tree-pane, [data-main], .main .top-bar-title") === true`, { label: "tree multi-select bin focuses pane or title" });
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      expect(await atom!.kernel.get(dir)).not.toBeNull();

      // Remote removal of the last child while focused: focus lands on pane or title (never parent folder's tree row).
      const lastDir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "RemoteLastDir", type: "atom.folder" } })).id;
      const onlyChild = (await atom!.kernel.create({ parent_id: lastDir, doc: { name: "only.txt", type: "atom.file.text", text: "x" } })).id;
      try {
        await page!.go(`${origin}/`);
        await page!.go(`${origin}/atoms/${lastDir}`);
        expect(await page!.until(`document.querySelector('[data-tree-id="${onlyChild}"]') !== null`)).toBe(true);
        await page!.evaluate(`document.querySelector('[data-tree-id="${onlyChild}"]').focus()`);
        expect(await watchReady(page!)).toBe(true);
        await atom!.kernel.remove(onlyChild);
        expect(await page!.until(`document.querySelector('[data-tree-id="${onlyChild}"]') === null`)).toBe(true);
        await expectFocus(page!, `document.activeElement?.matches(".explorer-folder-pane, .explorer-tree-pane, [data-main], .main .top-bar-title") === true`, { label: "remote last-child removal focuses pane or title" });
        // timer-wait: past the 500 ms guard
        await Bun.sleep(550);
        await pressBinKey();
        expect(await atom!.kernel.get(lastDir)).not.toBeNull();
      } finally {
        await leaveAndRemove(lastDir);
      }

      // Held ancestor children during reload: Tabbing into folder pane keeps focus after release.
      const heldScript = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__heldChildren = [];
          const orig = window.fetch;
          window.fetch = (input, init) => {
            const u = typeof input === "string" ? input : input.url;
            if (u.includes("/atoms/${ids.notes}/children") && !window.__releasedChildren) {
              return new Promise(resolve => window.__heldChildren.push(() => resolve(orig(input, init))));
            }
            return orig(input, init);
          };
        })()`,
      });
      try {
        await page!.go(`${origin}/atoms/${ids.sub}`);
        expect(await page!.until(`document.querySelectorAll(".explorer-folder-pane .atoms-list-row").length >= 1 && window.__heldChildren.length > 0`)).toBe(true);
        await page!.evaluate(`document.querySelector(".explorer-folder-pane .atoms-list-row").focus()`);
        await page!.evaluate(`window.__releasedChildren = true; window.__heldChildren.splice(0).forEach(fn => fn());`);
        expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"]')].some(r => r.textContent?.includes("alpha.md"))`)).toBe(true);
        await expectFocus(page!, `document.activeElement?.closest(".explorer-folder-pane") !== null`, { label: "focus stays in folder pane after ancestor children release" });
      } finally {
        await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: heldScript.identifier }).catch(() => {});
      }

      // 500 on chosen atom lookup settles awaitingChosen so place-focus still finishes cleanly.
      const fakeId = "zzzzzzzzzzzz";
      await page!.go(`${origin}/atoms/${ids.notes}`);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Notes"`)).toBe(true);
      const failScript = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch;
          window.fetch = (input, init) => {
            const u = typeof input === "string" ? input : input.url;
            if (u.endsWith("/api/v1/atoms/${fakeId}")) {
              return Promise.resolve(new Response(JSON.stringify({ error: "store.failed" }), { status: 500, headers: { "content-type": "application/json" } }));
            }
            return orig(input, init);
          };
        })()`,
      });
      try {
        await page!.evaluate(`history.replaceState({ ...(history.state || {}), chosen: ${JSON.stringify(fakeId)}, open: false }, "", location.pathname)`);
        await page!.reload();
        await expectFocus(page!, `document.activeElement?.getAttribute("data-tree-id") === ${JSON.stringify(ids.notes)}`, { label: "500 chosen lookup settles place-focus on place row" });
      } finally {
        await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: failScript.identifier }).catch(() => {});
      }
    } finally {
      await leaveAndRemove(dir);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("own agent named You shows AgentIcon with bare name; invisible names fall back; confusable person names get (person)", async () => {
    const agYou = await adminAsk("POST", "/api/v1/me/agents", { name: "You", permissions: ["atom.get", "atom.list", "atom.create"], current: ADMIN.password });
    expect(agYou.status).toBe(201);
    const agHelper = await adminAsk("POST", "/api/v1/me/agents", { name: "House helper", permissions: ["atom.get", "atom.list", "atom.create"], current: ADMIN.password });
    expect(agHelper.status).toBe(201);
    const agInv = await adminAsk("POST", "/api/v1/me/agents", { name: "RealAgent", permissions: ["atom.get", "atom.list", "atom.create"], current: ADMIN.password });
    expect(agInv.status).toBe(201);
    const invAgAtom = await atom!.kernel.get(String(agInv.body.id));
    if (invAgAtom) {
      await atom!.kernel.update(invAgAtom.id, { doc: { ...invAgAtom.doc, label: "\u200B\u200C " } });
    }
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const lookUser = await atom!.kernel.create({ parent_id: usersRoot, doc: { name: "Y\u043Eu\u200B", type: "atom.user" } });
    const invUser = await atom!.kernel.create({ parent_id: usersRoot, doc: { name: "\u200B ", type: "atom.user" } });

    const byYouAgent = await atom!.kernel.transaction(
      tx => tx.create({ parent_id: rootDir, doc: { name: "by-you-agent.md", type: "atom.file.markdown", text: "hi" } }),
      { agent: String(agYou.body.id), for: adminId },
    );
    const byHelper = await atom!.kernel.transaction(
      tx => tx.create({ parent_id: rootDir, doc: { name: "by-helper.md", type: "atom.file.markdown", text: "hi" } }),
      { agent: String(agHelper.body.id), for: adminId },
    );
    const byInvAgent = await atom!.kernel.transaction(
      tx => tx.create({ parent_id: rootDir, doc: { name: "by-inv-agent.md", type: "atom.file.markdown", text: "hi" } }),
      { agent: String(agInv.body.id), for: adminId },
    );
    const byLookUser = await atom!.kernel.create(
      { parent_id: rootDir, doc: { name: "by-look-user.md", type: "atom.file.markdown", text: "hi" } },
      lookUser.id,
    );
    const byInvUser = await atom!.kernel.create(
      { parent_id: rootDir, doc: { name: "by-inv-user.md", type: "atom.file.markdown", text: "hi" } },
      invUser.id,
    );
    try {
      await setViewport(1400, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms`);
      // Own agent named like a reserved label keeps "(agent)" + sign; non-reserved shows bare name + sign + hidden "agent" + title.
      expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent?.includes("by-you-agent.md") && Boolean(r.querySelector('.col-by svg rect[rx="4"]')) && r.querySelector(".col-by .by-agent-name")?.textContent?.trim() === "You (agent)" && r.querySelector(".col-by .by-agent")?.getAttribute("title") === "You, an agent" && !r.querySelector(".col-by .by-agent .visually-hidden"))`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent?.includes("by-helper.md") && Boolean(r.querySelector('.col-by svg rect[rx="4"]')) && r.querySelector(".col-by .by-agent-name")?.textContent?.trim() === "House helper" && r.querySelector(".col-by .by-agent")?.getAttribute("title") === "House helper, an agent" && r.querySelector(".col-by .by-agent .visually-hidden")?.textContent?.trim() === "agent")`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent?.includes("by-inv-agent.md") && Boolean(r.querySelector('.col-by svg rect[rx="4"]')) && r.querySelector(".col-by .by-agent-name")?.textContent?.trim() === "Agent" && r.querySelector(".col-by .by-agent")?.getAttribute("title") === "Agent" && !r.querySelector(".col-by .by-agent .visually-hidden"))`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent?.includes("by-look-user.md") && r.querySelector(".col-by")?.textContent?.trim()?.endsWith("(person)") === true)`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".atoms-list-row")].some(r => r.textContent?.includes("by-inv-user.md") && r.querySelector(".col-by")?.textContent?.trim() === "Someone else")`)).toBe(true);

      expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent?.includes("by-you-agent.md"))`)).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "by-you-agent.md" && document.querySelector(".inspector")?.innerText.includes(", by You, an agent")`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent?.includes("by-helper.md"))`)).toBe(true);
      expect(await page!.until(`document.querySelector(".inspector-name")?.textContent === "by-helper.md" && document.querySelector(".inspector")?.innerText.includes(", by House helper, an agent")`)).toBe(true);
      // Inspector More -> Created by uses changedByOf too.
      expect(await clickWhen(page!, `[...document.querySelectorAll(".inspector-more-part button")].find(b => b.textContent?.trim() === "More")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".info-more")?.innerText.includes("House helper, an agent") === true`)).toBe(true);

      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${byYouAgent.id}`);
      expect(await page!.until(`Boolean(document.querySelector('.atoms-bar-by svg rect[rx="4"]')) && document.querySelector(".atoms-bar-by-text")?.textContent?.trim() === "You (agent)"`)).toBe(true);

      // Bar time is always whole or absent across 1280 and widening 1010 -> 1440; when shown it keeps the agent sign.
      // Direct file links open in Explorer now, leaving room for both time and agent sign at 1280, 1200, 1360, and 1440.
      await page!.go(`${origin}/atoms/${byHelper.id}`);
      for (const vw of [1280, 1010, 1100, 1200, 1280, 1360, 1440]) {
        await setViewport(vw, 800, { touch: false });
        expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "by-helper.md"`)).toBe(true);
        // The bar settles over several frames: the time is whole and keeps the sign, and where there is room it is there.
        const timeHasRoom = vw >= 1200;
        const settled = await page!.until(`(() => {
          const when = document.querySelector(".atoms-bar-when");
          const meta = document.querySelector(".atoms-bar-meta");
          if (!when || !meta) return ${!timeHasRoom};
          const clipped = when.scrollWidth > when.clientWidth + 0.5 || when.getBoundingClientRect().right > meta.getBoundingClientRect().right + 0.5;
          return !clipped && document.querySelector('.atoms-bar-meta svg rect[rx="4"]') !== null;
        })()`);
        expect([vw, settled]).toEqual([vw, true]);
      }

      // Opened from List the bar has two more buttons; the time and the sign still stand at 1280 (1600 where the font is wider).
      await setViewport(ROOMY_WIDTH, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${byHelper.id}`);
      expect(await page!.until(`document.querySelector('.explorer-action-btn[data-edit-action="edit"]') !== null && Boolean(document.querySelector(".atoms-bar-when")?.textContent) && document.querySelector('.atoms-bar-meta svg rect[rx="4"]') !== null`)).toBe(true);

      await setViewport(390, 844, { touch: true });
      await page!.go(`${origin}/atoms`);
      expect(await page!.until(`[...document.querySelectorAll(".phone-atom-row")].some(r => r.textContent?.includes("by-you-agent.md") && Boolean(r.querySelector('svg rect[rx="4"]')) && r.querySelector(".by-agent-name")?.textContent?.trim() === "You (agent)")`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".phone-atom-row")].find(r => r.textContent?.includes("by-you-agent.md"))?.closest(".phone-row-wrap")?.querySelector(".phone-row-dots")`)).toBe(true);
      expect(await page!.until(`Boolean(document.querySelector('dialog.atom-phone-sheet svg rect[rx="4"]')) && document.querySelector("dialog.atom-phone-sheet .by-agent-name")?.textContent?.trim() === "You (agent)"`)).toBe(true);
      await key("Escape", "Escape", 27);
    } finally {
      await leaveAndRemove(byYouAgent.id, byHelper.id, byInvAgent.id, byLookUser.id, byInvUser.id, lookUser.id, invUser.id);
      await adminAsk("DELETE", `/api/v1/me/agents/${agYou.body.id}`, { current: ADMIN.password });
      await adminAsk("DELETE", `/api/v1/me/agents/${agHelper.body.id}`, { current: ADMIN.password });
      await adminAsk("DELETE", `/api/v1/me/agents/${agInv.body.id}`, { current: ADMIN.password });
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("Columns last-row remote removal focuses pane or title; Undo after navigating away restores to original folder without stealing focus", async () => {
    const colDir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "ColLastDir", type: "atom.folder" } })).id;
    const only = (await atom!.kernel.create({ parent_id: colDir, doc: { name: "col-only.txt", type: "atom.file.text", text: "1" } })).id;
    const undoDir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "UndoOrigDir", type: "atom.folder" } })).id;
    const otherDir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "UndoOtherDir", type: "atom.folder" } })).id;
    const movable = (await atom!.kernel.create({ parent_id: undoDir, doc: { name: "undo-me.txt", type: "atom.file.text", text: "hi" } })).id;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${colDir}`);
      expect(await page!.until(`document.querySelector('[data-live-id="${only}"]') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-live-id="${only}"]').focus()`);
      expect(await watchReady(page!)).toBe(true);
      await atom!.kernel.remove(only);
      expect(await page!.until(`document.querySelector('[data-live-id="${only}"]') === null`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.matches(".explorer-folder-pane, .explorer-tree-pane, [data-main], .main .top-bar-title") === true`, { label: "Columns last-row remote removal focuses pane or title" });

      // Undo after navigating to another folder puts the file back where it was.
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${undoDir}`);
      expect(await page!.until(`document.querySelector('.explorer-folder-pane .atoms-list-row[data-list-id="${movable}"]') !== null`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.explorer-folder-pane .atoms-list-row[data-list-id="${movable}"] .row-dots-btn')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".atom-menu .atom-menu-item")].find(i => i.textContent?.includes("Move to Bin"))`)).toBe(true);
      expect(await page!.until(`document.querySelector(".bin-toast button") !== null`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('[role="treeitem"]')].find(r => r.textContent?.includes("UndoOtherDir"))`)).toBe(true);
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "UndoOtherDir"`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".bin-toast button")].find(b => b.textContent?.trim() === "Undo")`)).toBe(true);
      // The message closes at the press, before the file is back: wait for the word that it is.
      expect(await page!.until(`document.querySelector(".bin-toast") === null && document.querySelector('[role="status"]')?.textContent?.includes("Restored") === true`)).toBe(true);
      const restored = await atom!.kernel.get(movable);
      expect(restored?.parent_id).toBe(undoDir);
    } finally {
      await leaveAndRemove(colDir, undoDir, otherDir);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("MK11, LV6: the Bin key takes only a row drawn as taken, a selection goes with its folder, and a removed row gives the focus to a selected one", async () => {
    const make = async (parent: Id, name: string, folder = false) =>
      (await atom!.kernel.create({ parent_id: parent, doc: folder ? { name, type: "atom.folder" } : { name, type: "atom.file.text", text: name } })).id;
    const dir = await make(rootDir, "KeyBinDir", true);
    const inner = await make(dir, "a-inner", true);
    const b = await make(dir, "b.txt");
    const c = await make(dir, "c.txt");
    const d = await make(dir, "d.txt");
    const e = await make(dir, "e.txt");
    const deep = await make(inner, "deep.txt");
    const other = await make(rootDir, "KeyBinOther", true);
    const lone = await make(other, "lone.txt");
    const row = (id: string) => `document.querySelector('.atoms-list-row[data-list-id="${id}"]')`;
    const addToSelection = (id: string) =>
      page!.evaluate(`(() => {
        const r = ${row(id)};
        r.focus();
        r.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      })()`);
    const selectedAre = (wanted: string[]) =>
      page!.until(`JSON.stringify([...document.querySelectorAll('.atoms-list-row[aria-selected="true"]')].map(r => r.dataset.listId).sort()) === ${JSON.stringify(JSON.stringify([...wanted].sort()))}`);
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${dir}`);
      expect(await page!.until(`${row(e)} !== null`)).toBe(true);

      // One row selected, the focus on another: the key takes neither.
      await addToSelection(b);
      expect(await selectedAre([b])).toBe(true);
      await addToSelection(c);
      expect(await selectedAre([b, c])).toBe(true);
      await addToSelection(b);
      expect(await selectedAre([c])).toBe(true);
      await expectFocus(page!, `document.activeElement === ${row(b)}`, { label: "the focus is on the row that is not selected" });
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      // timer-wait: confirm the Bin key does not take a row that is not selected
      await Bun.sleep(120);
      expect(await atom!.kernel.get(b)).not.toBeNull();
      expect(await atom!.kernel.get(c)).not.toBeNull();

      // The row with the focus goes away: a selected row takes the focus, not the neighbour.
      await addToSelection(e);
      expect(await selectedAre([c, e])).toBe(true);
      expect(await watchReady(page!)).toBe(true);
      await atom!.kernel.remove(e);
      expect(await page!.until(`${row(e)} === null`)).toBe(true);
      await expectFocus(page!, `document.activeElement === ${row(c)}`, { label: "a selected row takes the focus, not the neighbour" });
      expect(await atom!.kernel.get(d)).not.toBeNull();

      // A selection ended by Escape, and by its last row pressed again, gives the focus back to the chosen row.
      await page!.evaluate(`${row(b)}.click()`);
      expect(await selectedAre([b])).toBe(true);
      await addToSelection(d);
      expect(await selectedAre([b, d])).toBe(true);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      expect(await selectedAre([b])).toBe(true);
      await expectFocus(page!, `document.activeElement === ${row(b)}`, { label: "Escape gives the focus back to the chosen row" });
      await addToSelection(d);
      expect(await selectedAre([b, d])).toBe(true);
      await addToSelection(b);
      expect(await selectedAre([d])).toBe(true);
      await addToSelection(d);
      expect(await selectedAre([b])).toBe(true);
      await expectFocus(page!, `document.activeElement === ${row(b)}`, { label: "the last row pressed again gives the focus back to the chosen row" });

      // With the focus moved to a row beside the chosen one, the key takes neither; on the chosen row it takes that.
      await page!.evaluate(`${row(d)}.focus()`);
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      // timer-wait: confirm the Bin key does not take a row beside the chosen one
      await Bun.sleep(120);
      expect(await atom!.kernel.get(d)).not.toBeNull();
      expect(await atom!.kernel.get(b)).not.toBeNull();
      await page!.evaluate(`${row(b)}.focus()`);
      await pressBinKey();
      expect(await page!.until(`${row(b)} === null`)).toBe(true);
      expect(await atom!.kernel.get(b)).toBeNull();
      expect(await atom!.kernel.get(d)).not.toBeNull();

      // To another folder by Search, which takes the list away while the place is looked for: the selection is gone.
      await addToSelection(c);
      await addToSelection(d);
      expect(await selectedAre([c, d])).toBe(true);
      await pressFindKey(page!);
      expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await typeInPage(page!, "KeyBinOther", { selector: ".find-input" });
      expect(await clickWhen(page!, `[...document.querySelectorAll('#find-listbox [role="option"]')].find(o => o.textContent?.includes("KeyBinOther"))`)).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${other}" && ${row(lone)} !== null`)).toBe(true);
      await page!.evaluate(`${row(lone)}.focus()`);
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      expect(await page!.until(`${row(lone)} === null`)).toBe(true);
      expect(await atom!.kernel.get(lone)).toBeNull();
      await page!.go(`${origin}/atoms/${dir}`);
      expect(await page!.until(`${row(c)} !== null`)).toBe(true);

      // Into another folder: nothing of the old selection is left to hold the key back.
      await addToSelection(c);
      expect(await selectedAre([c])).toBe(true);
      await page!.evaluate(`${row(inner)}.focus()`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      expect(await page!.until(`location.pathname === "/atoms/${inner}" && ${row(deep)} !== null`)).toBe(true);
      await page!.evaluate(`${row(deep)}.focus()`);
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      expect(await page!.until(`${row(deep)} === null`)).toBe(true);
      expect(await atom!.kernel.get(deep)).toBeNull();
    } finally {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
      await leaveAndRemove(dir, other);
    }
  }, 60_000);

  test("UX4, MK11: with the chosen file's row not read yet, a view takes the focus itself, never its first row, and the Bin key takes no row one did not go to", async () => {
    const make = async (name: string) => (await atom!.kernel.create({ parent_id: dir, doc: { name, type: "atom.file.text", text: name } })).id;
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "NoRowDir", type: "atom.folder" } })).id;
    const first = await make("a-first.txt");
    const chosen = await make("z-chosen.txt");
    let script: string | null = null;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      // The list answers without the chosen file, as a long one does for a file past the pages it read.
      script = ((await page!.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const answer = await orig(input, init);
            if (!url.includes("/api/v1/atoms/${dir}/children") || !answer.ok) return answer;
            const body = await answer.json();
            body.atoms = body.atoms.filter(a => a.id !== "${chosen}");
            return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
          };
        })()`,
      })) as { identifier: string }).identifier;
      for (const [view, attr, box] of [
        ["list", "data-list-id", ".atoms-list-pane"],
        ["tiles", "data-tile-id", ".atoms-tiles-pane"],
        ["columns", "data-col-id", ".columns"],
      ] as const) {
        const row = (id: string) => `document.querySelector('.main [${attr}="${id}"]')`;
        const boxHasFocus = `document.activeElement?.matches(${JSON.stringify(box)}) === true`;
        const second = await make(`b-second-${view}.txt`);
        await page!.go(`${origin}/`);
        await page!.go(`${origin}/atoms/${chosen}`);
        expect(await page!.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
        await pressMouse(page!, `document.querySelector('.segmented-btn[data-view="${view}"]')`);
        expect([view, await page!.until(`${row(second)} !== null`)]).toEqual([view, true]);
        await expectFocus(page!, boxHasFocus, { label: `${view}: the view takes the focus` });
        // timer-wait: past the 500 ms guard
        await Bun.sleep(550);
        await pressBinKey();
        // timer-wait: confirm the Bin key does not take a row
        await Bun.sleep(120);
        for (const id of [first, second, chosen]) expect([view, (await atom!.kernel.get(id)) !== null]).toEqual([view, true]);
        await page!.evaluate(`(() => { const r = ${row(second)}; r.focus(); r.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })); })()`);
        expect([view, await page!.until(`${row(second)}?.getAttribute("aria-selected") === "true"`)]).toEqual([view, true]);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect([view, await page!.until(`${row(second)}?.getAttribute("aria-selected") !== "true"`)]).toEqual([view, true]);
        await expectFocus(page!, `document.activeElement === ${row(second)}`, { label: `${view}: Escape leaves the focus where the person is` });
        // The key takes that row, whose ring is seen; the first row and the chosen file are left alone.
        expect([view, await page!.until(`${row(second)}?.matches(":focus-visible") === true`)]).toEqual([view, true]);
        // timer-wait: past the 500 ms guard
        await Bun.sleep(550);
        await pressBinKey();
        expect([view, await page!.until(`${row(second)} === null`)]).toEqual([view, true]);
        for (const id of [first, chosen]) expect([view, (await atom!.kernel.get(id)) !== null]).toEqual([view, true]);
      }
    } finally {
      if (script !== null) await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: script }).catch(() => {});
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
      await leaveAndRemove(dir);
    }
  }, 60_000);

  test("MK11: a selection ended in a long folder never scrolls it: the focus stays on the row one is at", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "LongPick", type: "atom.folder" } })).id;
    const made: string[] = [];
    for (let i = 0; i < 90; i++) made.push((await atom!.kernel.create({ parent_id: dir, doc: { name: `pick-${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: "p" } })).id);
    const [chosen, near, aside, far] = [made[2]!, made[4]!, made[5]!, made[70]!];
    const scrollerOf = (row: string) => `(() => { let el = ${row}; while (el && el.scrollHeight <= el.clientHeight + 1) el = el.parentElement; return el; })()`;
    try {
      await setViewport(1280, 800, { touch: false });
      for (const view of ["list", "tiles", "columns", "explorer"]) {
        const row = (id: string) => `document.querySelector('.main [data-live-id="${id}"]')`;
        expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: view, atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
        await page!.go(`${origin}/`);
        await page!.go(`${origin}/atoms/${dir}`);
        expect([view, await page!.until(`${row(chosen)} !== null`)]).toEqual([view, true]);
        await page!.evaluate(`${row(chosen)}.click()`);
        expect([view, await page!.until(`${row(chosen)}?.getAttribute("aria-selected") === "true"`)]).toEqual([view, true]);
        await nextFrames(page!, 4);
        await page!.evaluate(`window.__long = ${scrollerOf(row(chosen))}`);
        // Down to the far row, a screen at a time, as rows are drawn only near what is in sight.
        expect([view, await page!.until(`(() => { const r = ${row(far)}; if (r) { r.scrollIntoView({ block: "center" }); return true; } window.__long.scrollTop += 300; return false; })()`)]).toEqual([view, true]);
        await nextFrames(page!, 4);
        await page!.evaluate(`(() => { const r = ${row(far)}; r.focus({ preventScroll: true }); r.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })); })()`);
        expect([view, await page!.until(`${row(far)}?.getAttribute("aria-selected") === "true"`)]).toEqual([view, true]);
        await nextFrames(page!, 4);
        const before = await page!.evaluate<number>(`window.__long.scrollTop`);
        expect([view, before > 200]).toEqual([view, true]);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect([view, await page!.until(`${row(far)}?.getAttribute("aria-selected") !== "true"`)]).toEqual([view, true]);
        await nextFrames(page!, 6);
        expect([view, await page!.evaluate<number>(`window.__long.scrollTop`)]).toEqual([view, before]);
        await expectFocus(page!, `document.activeElement === ${row(far)}`, { label: `${view}: the focus stays on the row one is at` });

        // By its button (Clear in Info, Cancel in the bar), which goes away: the chosen row where it is in sight, else the title.
        const add = (id: string) => page!.evaluate(`(() => { const r = ${row(id)}; r.focus({ preventScroll: true }); r.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })); })()`);
        const button = `[...document.querySelectorAll("button")].find(b => ["Clear", "Cancel"].includes(b.textContent?.trim() ?? ""))`;
        await add(far);
        await pressMouse(page!, button);
        await expectFocus(page!, `document.activeElement?.matches(".main h1.top-bar-title") === true`, { label: `${view}: the title takes the focus` });
        await nextFrames(page!, 6);
        expect([view, await page!.evaluate<number>(`window.__long.scrollTop`)]).toEqual([view, before]);
        await page!.evaluate(`window.__long.scrollTop = 0`);
        expect([view, await page!.until(`${row(near)} !== null && ${row(chosen)} !== null`)]).toEqual([view, true]);
        await nextFrames(page!, 4);
        await add(near);
        await pressMouse(page!, button);
        await expectFocus(page!, `document.activeElement === ${row(chosen)}`, { label: `${view}: the chosen row in sight takes the focus` });
        if (view !== "list") continue;
        // Under the header the chosen row is not in sight: Escape leaves the focus on the row one is at.
        const middle = (el: string) => `(() => { const b = ${el}.getBoundingClientRect(); return (b.top + b.bottom) / 2; })()`;
        const header = `document.querySelector(".atoms-list-header")`;
        await page!.evaluate(`window.__long.scrollTop += ${middle(row(chosen))} - ${middle(header)}`);
        await nextFrames(page!, 4);
        expect(Math.abs((await page!.evaluate<number>(middle(row(chosen)))) - (await page!.evaluate<number>(middle(header))))).toBeLessThan(2);
        await add(near);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await page!.until(`${row(near)}?.getAttribute("aria-selected") !== "true"`)).toBe(true);
        await expectFocus(page!, `document.activeElement === ${row(near)}`, { label: "a chosen row under the header is not in sight" });

        // Nothing chosen, and the row whose selection Escape ended is scrolled away: its focus is drawn where nobody sees it, so the Bin key does not take it.
        await page!.go(`${origin}/`);
        await page!.go(`${origin}/atoms/${dir}`);
        expect(await page!.until(`${row(aside)} !== null`)).toBe(true);
        await page!.evaluate(`window.__long = ${scrollerOf(row(aside))}`);
        await add(aside);
        expect(await page!.until(`${row(aside)}?.getAttribute("aria-selected") === "true"`)).toBe(true);
        await page!.evaluate(`window.__long.scrollTop += ${middle(row(aside))} - ${middle(header)} + 60`);
        await nextFrames(page!, 4);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await expectFocus(page!, `document.activeElement === ${row(aside)} && document.activeElement.matches(":focus-visible") && document.querySelector('.main [aria-selected="true"]') === null`, { label: "the focus is drawn on the row scrolled away" });
        // timer-wait: past the 500 ms guard
        await Bun.sleep(550);
        await pressBinKey();
        // timer-wait: confirm the Bin key does not take a row that is scrolled away
        await Bun.sleep(120);
        expect(await atom!.kernel.get(aside as Id)).not.toBeNull();
        await page!.evaluate(`window.__long.scrollTop = 0`);
        await nextFrames(page!, 4);
        await pressBinKey();
        expect(await page!.until(`${row(aside)} === null`)).toBe(true);
        expect(await atom!.kernel.get(aside as Id)).toBeNull();
      }
    } finally {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
      await leaveAndRemove(dir);
    }
  }, 60_000);

  test("SC1, UX5: made narrow before the phone's part has come, the window keeps its wide view until it is there", async () => {
    const file = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "late-phone.md", type: "atom.file.markdown", text: "late" } })).id;
    // The part is not fetched ahead here, and comes late.
    const { identifier } = await page!.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.requestIdleCallback = () => 0;` });
    const slow = (latency: number) => page!.send("Network.emulateNetworkConditions", { offline: false, latency, downloadThroughput: -1, uploadThroughput: -1 });
    try {
      await setViewport(1100, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${file}`);
      expect(await page!.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        window.__narrow = { kept: 0, empty: 0 };
        const look = () => {
          if (innerWidth < 700) {
            if (document.querySelector(".atoms-explorer") !== null) window.__narrow.kept++;
            else if (document.querySelector(".phone-read") === null) window.__narrow.empty++;
          }
          if (document.querySelector(".phone-read") === null) requestAnimationFrame(look);
        };
        look();
      })()`);
      await page!.send("Network.enable");
      await page!.send("Network.setCacheDisabled", { cacheDisabled: true });
      await slow(600);
      await setViewport(600, 800, { touch: false });
      expect(await page!.until(`document.querySelector(".phone-read") !== null`)).toBe(true);
      const seen = await page!.evaluate<{ kept: number; empty: number }>(`window.__narrow`);
      expect(seen.empty).toBe(0);
      expect(seen.kept).toBeGreaterThan(5);
    } finally {
      await slow(0).catch(() => {});
      await page!.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});
      await setViewport(1280, 800, { touch: false });
      await leaveAndRemove(file);
    }
  }, 60_000);

  test("UX5: a menu or sheet opened from the bar while its view still comes is open when the view is there", async () => {
    const top = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "A folder with a long name to fold", type: "atom.folder" } })).id;
    const inner = (await atom!.kernel.create({ parent_id: top, doc: { name: "Another folder with a long name", type: "atom.folder" } })).id;
    const deep = (await atom!.kernel.create({ parent_id: inner, doc: { name: "The last folder with a long name", type: "atom.folder" } })).id;
    const barButton = (name: string) => `document.querySelector('.main .top-bar button[aria-label="${name}"]')`;
    const viewButton = (view: string) => `document.querySelector('.segmented-btn[data-view="${view}"]')`;
    try {
      await setViewport(900, 800, { touch: false });
      // A script Chrome still has in its memory is not held below.
      await page!.send("Network.enable");
      await page!.send("Network.setCacheDisabled", { cacheDisabled: true });
      for (const [from, view] of [["tiles", "explorer"], ["tiles", "columns"], ["tiles", "list"], ["list", "tiles"]] as const) {
        for (const [name, opens] of [["Earlier steps", ".atom-menu .atom-menu-item"], ["New", ".atom-menu .atom-menu-item"], ["More", ".atom-menu .atom-menu-item"]] as const) {
          const at = `${from} to ${view}, ${name}`;
          expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: from, atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
          await page!.go(`${origin}/atoms/${deep}`);
          expect([at, await page!.until(`document.querySelector(".atoms-view-waiting") === null && ${viewButton(from)}?.getAttribute("aria-pressed") === "true" && ${barButton("New")} !== null`)]).toEqual([at, true]);
          // The view's own script is held, so what is pressed is pressed in the bar that waits for it.
          await page!.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Script" }] });
          expect([at, await clickWhen(page!, viewButton(view))]).toEqual([at, true]);
          expect([at, await page!.until(`document.querySelector(".main .atoms-view-waiting") !== null && ${barButton(name)} !== null`)]).toEqual([at, true]);
          expect([at, await clickWhen(page!, barButton(name))]).toEqual([at, true]);
          expect([at, await page!.until(`${barButton(name)}?.getAttribute("aria-expanded") === "true"`)]).toEqual([at, true]);
          expect([at, await page!.evaluate<boolean>(`document.querySelector(".main .atoms-view-waiting") !== null`)]).toEqual([at, true]);
          await page!.send("Fetch.disable");
          expect([at, await page!.until(`document.querySelector(".atoms-view-waiting") === null && document.querySelector(${JSON.stringify(opens)}) !== null && ${barButton(name)}?.getAttribute("aria-expanded") === "true"`)]).toEqual([at, true]);
          // The focus is in what is open, stays there once the new view has drawn itself, and goes back to the button.
          await nextFrames(page!, 3);
          await expectFocus(page!, `document.activeElement?.closest(".atom-menu, dialog[open]")`, { label: `${at}: in what is open` });
          await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
          await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
          expect([at, await page!.until(`document.querySelector(${JSON.stringify(opens)}) === null`)]).toEqual([at, true]);
          await expectFocus(page!, `document.activeElement === ${barButton(name)}`, { label: `${at}: closed again` });
        }
      }
    } finally {
      await page!.send("Fetch.disable").catch(() => {});
      await page!.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
      await setViewport(1280, 800, { touch: false });
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
      await leaveAndRemove(top);
    }
  }, 60_000);

  test("UX4: a file far down its folder, opened from Home or Search, has its row in sight and the focus on the title, and the bar keeps still while it opens", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "FarDown", type: "atom.folder" } })).id;
    let far = "";
    for (let i = 1; i <= 140; i++) {
      const made = await atom!.kernel.create({ parent_id: dir, doc: { name: `far-${String(i).padStart(3, "0")}.md`, type: "atom.file.markdown", text: "far" } });
      if (i === 97) far = made.id;
    }
    const rowInSight = `(() => {
      const row = document.querySelector('[data-tree-id="${far}"]')?.getBoundingClientRect();
      const pane = document.querySelector(".explorer-tree-pane")?.getBoundingClientRect();
      return row !== undefined && pane !== undefined && row.top >= pane.top && row.bottom <= Math.min(pane.bottom, innerHeight);
    })()`;
    const fromSearch = async (start: string) => {
      await page!.go(`${origin}${start}`);
      expect(await page!.until(`document.querySelector(".main h1") !== null`)).toBe(true);
      await pressFindKey(page!);
      expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await typeInPage(page!, "far-097.md", { selector: ".find-input" });
      expect(await page!.until(`document.querySelector('#find-listbox [role="option"][aria-selected="true"]')?.textContent?.includes("far-097.md") === true`)).toBe(true);
      await key("Enter", "Enter", 13);
    };
    const openedCalmly = async (from: string) => {
      expect([from, await page!.until(`location.pathname === "/atoms/${far}" && document.querySelector('.explorer-action-btn[data-edit-action="edit"]') !== null && ${rowInSight}`)]).toEqual([from, true]);
      await expectFocus(page!, `document.activeElement?.matches("h1, h1 *") === true && document.activeElement?.closest(".main") !== null`, { label: `the title has the focus, from ${from}` });
    };
    // Every `/open` is held until the test lets it go, on every page loaded meanwhile.
    const held = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const orig = window.fetch;
        window.__letOpen = null;
        const gate = new Promise(resolve => { window.__letOpen = resolve; });
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input.url;
          if (u.endsWith("/open")) await gate;
          return orig(input, init);
        };
      })()`,
    });
    try {
      await setViewport(ROOMY_WIDTH, 700, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await fromSearch("/sites");
      const whenLeft = `document.querySelector(".atoms-bar-when")?.getBoundingClientRect().left ?? null`;
      expect(await page!.until(`location.pathname === "/atoms/${far}" && ${rowInSight} && document.querySelector(".edit-place") !== null`)).toBe(true);
      await nextFrames(page!, 6);
      const before = await page!.evaluate<number | null>(whenLeft);
      expect(before).not.toBeNull();
      await page!.evaluate(`window.__letOpen()`);
      await openedCalmly("Sites, by Search");
      await nextFrames(page!, 6);
      expect(await page!.evaluate<number | null>(whenLeft)).toBe(before);
      expect(await page!.evaluate<boolean>(`document.querySelector(".edit-place") === null`)).toBe(true);
    } finally {
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: held.identifier }).catch(() => {});
    }
    // The bad order, forced: `refocusPending` (known by its look at the open file's `.mode`) is kept until the waiting
    // view's title stands, so that title gets the focus and is then replaced by the real one.
    const forced = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const later = window.setTimeout;
        let kept = null;
        const push = history.pushState.bind(history);
        history.pushState = (...args) => {
          push(...args);
          if (location.pathname === "/atoms/${far}") kept = [];
        };
        window.setTimeout = (fn, ms, ...rest) => (kept !== null && !ms && /\\.mode\\b/.test(String(fn)) ? (kept.push(fn), 0) : later(fn, ms, ...rest));
        new MutationObserver(() => {
          if (kept === null || document.querySelector(".main .atoms-view-waiting") === null || document.querySelector(".main h1.crumb-h1") === null) return;
          const due = kept;
          kept = null;
          for (const fn of due) fn();
          window.__titleReplaced = document.activeElement;
        }).observe(document, { childList: true, subtree: true });
      })()`,
    });
    try {
      await fromSearch("/");
      await openedCalmly("Home, by Search");
      expect(await page!.evaluate<boolean>(`window.__titleReplaced?.tagName === "H1" && !window.__titleReplaced.isConnected`)).toBe(true);
      // A tree scrolled away by hand stays where it was put.
      await page!.evaluate(`(() => { let el = document.querySelector('[data-tree-id="${far}"]'); while (el && el.scrollHeight <= el.clientHeight + 1) el = el.parentElement; el.scrollTop = 0; })()`);
      await nextFrames(page!, 6);
      expect(await page!.evaluate<boolean>(rowInSight)).toBe(false);

      expect((await adminAsk("PUT", `/api/v1/atoms/${far}/draft`, { text: "far draft", revision: 1, base: null })).status).toBe(200);
      await page!.go(`${origin}/`);
      expect(await clickWhen(page!, `document.querySelector('[data-live-id="carry:${far}"]')`)).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${far}" && ${rowInSight}`)).toBe(true);
    } finally {
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: forced.identifier }).catch(() => {});
      await adminAsk("DELETE", `/api/v1/atoms/${far}/draft`).catch(() => {});
      await leaveAndRemove(dir);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("SC1, UX1: direct file links open in Explorer with its tree (Home, Search, 403 parent, Focus exit, draft Edit, folded tree, reload focus) while List/Columns/Tiles/Phone keep Open surface", async () => {
    const dirA = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "DirectA", type: "atom.folder" } })).id;
    const dirB = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "DirectB", type: "atom.folder" } })).id;
    const fileA = (await atom!.kernel.create({ parent_id: dirA, doc: { name: "direct-alpha.md", type: "atom.file.markdown", text: "alpha body" } })).id;
    const fileB = (await atom!.kernel.create({ parent_id: dirB, doc: { name: "direct-beta.md", type: "atom.file.markdown", text: "beta body" } })).id;
    let unlistRestoreId: string | null = null;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

      // 1a. From Home Carry on draft -> opens inside Explorer in Edit mode (Done + iframe focused), Back returns to Home.
      expect((await adminAsk("PUT", `/api/v1/atoms/${fileA}/draft`, { text: "alpha draft body", revision: 1, base: null })).status).toBe(200);
      await page!.go(`${origin}/`);
      const carried = await page!.until(`document.querySelector('[data-live-id="carry:${fileA}"]') !== null`);
      expect(carried ? "" : await page!.evaluate<string>(`location.pathname + " " + document.querySelector(".main")?.innerText`), "Home shows the draft under Carry on").toBe("");
      expect(await clickWhen(page!, `document.querySelector('[data-live-id="carry:${fileA}"]')`)).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${fileA}" && document.querySelector(".atoms-explorer") !== null && document.querySelector(".explorer-tree-pane") !== null && !document.querySelector(".open-surface")`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Done") && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
      await expectFocus(page!, `document.activeElement === document.querySelector("iframe.app-frame")`, { label: "draft opened from Home focuses editor frame" });
      await page!.evaluate(`history.back()`);
      expect(await page!.until(`location.pathname === "/" && document.querySelector(".home") !== null`)).toBe(true);
      await adminAsk("DELETE", `/api/v1/atoms/${fileA}/draft`);

      // 1b. From Search (⌘K) on /sites -> opens inside Explorer with tree, Back returns to /sites.
      await page!.go(`${origin}/sites`);
      expect(await page!.until(`document.querySelector(".sites-view, .main .top-bar-title") !== null`)).toBe(true);
      await pressFindKey(page!);
      expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await typeInPage(page!, "direct-beta.md", { selector: ".find-input" });
      expect(await clickWhen(page!, `[...document.querySelectorAll('#find-listbox [role="option"]')].find(o => o.textContent?.includes("direct-beta.md"))`)).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${fileB}" && document.querySelector(".atoms-explorer") !== null && document.querySelector(".explorer-tree-pane") !== null && !document.querySelector(".open-surface")`)).toBe(true);
      await page!.evaluate(`history.back()`);
      expect(await page!.until(`location.pathname === "/sites"`)).toBe(true);

      // 2. Cold load with saved non-Explorer views awaits ensurePrefs() and keeps .open-surface; Phone keeps PhoneRead.
      for (const view of ["list", "columns", "tiles"] as const) {
        expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: view, atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
        await page!.go(`${origin}/atoms/${fileA}`);
        expect(await page!.until(`document.querySelector(".open-surface") !== null && !document.querySelector(".explorer-tree-pane")`)).toBe(true);
        expect(await page!.evaluate<string>(`document.querySelector(".explorer-back")?.getAttribute("aria-label") ?? ""`)).toBe("Back to DirectA");
        expect(await clickWhen(page!, `document.querySelector(".explorer-back")`)).toBe(true);
        expect(await page!.until(`location.pathname === "/atoms/${dirA}" && !document.querySelector(".open-surface")`)).toBe(true);
      }
      await setViewport(390, 844, { touch: true });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${fileA}`);
      expect(await page!.until(`document.querySelector(".phone-read") !== null && document.querySelector(".phone-read-bar") !== null && !document.querySelector(".explorer-tree-pane")`)).toBe(true);
      await setViewport(1280, 800, { touch: false });

      // 3. Reload with tree unfolded focuses the file's tree row.
      await page!.go(`${origin}/atoms/${fileA}`);
      expect(await page!.until(`document.querySelector('[data-tree-id="${fileA}"]') !== null`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.getAttribute?.("data-tree-id") === "${fileA}"`, { label: "reload focuses file tree row" });

      // 3b. The page's title names what is shown, also right after another view is chosen.
      expect(await page!.until(`document.title === "direct-alpha.md – avioos"`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector(".atoms-list-row") !== null && document.title === "DirectA – avioos"`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector(".explorer-tree-pane") !== null`)).toBe(true);
      await page!.go(`${origin}/atoms/${fileA}`);
      expect(await page!.until(`document.querySelector('[data-tree-id="${fileA}"]') !== null`)).toBe(true);

      // 3c. MK7: a file open by its own address goes to the Bin: its neighbour in the tree is chosen, drawn so, and has the focus.
      const binned = (await atom!.kernel.create({ parent_id: dirB, doc: { name: "direct-gone.txt", type: "atom.file.text", text: "gone" } })).id;
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${binned}`);
      expect(await page!.until(`document.querySelector('[data-tree-id="${binned}"]') !== null`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.getAttribute?.("data-tree-id") === "${binned}"`, { label: "a file by link has its row focused" });
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      expect(await page!.until(`document.querySelector('[data-tree-id="${binned}"]') === null`)).toBe(true);
      expect(await atom!.kernel.get(binned)).toBeNull();
      await expectFocus(page!, `document.activeElement?.getAttribute?.("data-tree-id") === "${fileB}" && document.activeElement?.getAttribute?.("aria-selected") === "true"`, { label: "the neighbour is chosen and has the focus" });
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "direct-beta.md"`)).toBe(true);
      await page!.go(`${origin}/atoms/${fileA}`);
      expect(await page!.until(`document.querySelector('[data-tree-id="${fileA}"]') !== null`)).toBe(true);

      // 4. Folded tree stays folded across SPA direct file link and focuses title instead of body.
      expect(await clickWhen(page!, `document.querySelector("[data-tree-toggle]")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".explorer-tree-pane") === null`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll(".side-place")].find(b => b.textContent?.trim() === "Home")`)).toBe(true);
      expect(await page!.until(`location.pathname === "/" && document.querySelector(".home") !== null`)).toBe(true);
      await pressFindKey(page!);
      expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await typeInPage(page!, "direct-beta.md", { selector: ".find-input" });
      expect(await clickWhen(page!, `[...document.querySelectorAll('#find-listbox [role="option"]')].find(o => o.textContent?.includes("direct-beta.md"))`)).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${fileB}" && document.querySelector(".atoms-explorer") !== null && document.querySelector(".explorer-tree-pane") === null && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "direct-beta.md"`)).toBe(true);
      await expectFocus(page!, `document.activeElement !== null && document.activeElement !== document.body && document.activeElement !== document.documentElement`, { label: "folded tree keeps focus off body" });
      // Unfold tree again for remaining subtests.
      expect(await clickWhen(page!, `document.querySelector("[data-tree-toggle]")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".explorer-tree-pane") !== null`)).toBe(true);

      // 5. File inside a folder one may not list (/children 403): opens file calmly, tree shows "You can’t see inside", no failure banner, focus off body.
      const added = (await page!.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/api/v1/atoms/${dirB}/children")) {
              return Promise.resolve(new Response(JSON.stringify({ error: "auth.forbidden" }), { status: 403, headers: { "content-type": "application/json" } }));
            }
            return orig(input, init);
          };
        })()`,
      })) as { identifier: string };
      unlistRestoreId = added.identifier;
      await page!.go(`${origin}/atoms/${fileB}`);
      expect(await page!.until(`document.querySelector(".atoms-explorer") !== null && document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "direct-beta.md" && document.querySelector("iframe.app-frame") !== null`)).toBe(true);
      expect(await page!.until(`document.querySelector(".tree-failed-row")?.textContent?.includes("You can’t see inside") === true`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.matches(".main h1.top-bar-title") === true`, { label: "a file with no row in the tree gives the focus to the title, not to its folder's row" });
      // timer-wait: past the 500 ms guard
      await Bun.sleep(550);
      await pressBinKey();
      // timer-wait: confirm the Bin key does not take the folder or the file
      await Bun.sleep(120);
      expect(await atom!.kernel.get(dirB)).not.toBeNull();
      expect(await atom!.kernel.get(fileB)).not.toBeNull();
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: unlistRestoreId });
      unlistRestoreId = null;

      // 6. Direct file link outside active Focus ends Focus with "You left Focus." and "Go back".
      await page!.go(`${origin}/atoms/${dirA}`);
      expect(await clickWhen(page!, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Focus")`)).toBe(true);
      expect(await page!.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
      await pressFindKey(page!);
      expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      await typeInPage(page!, "direct-beta.md", { selector: ".find-input" });
      expect(await clickWhen(page!, `[...document.querySelectorAll('#find-listbox [role="option"]')].find(o => o.textContent?.includes("direct-beta.md"))`)).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${fileB}" && document.querySelector(".focus-desk.focus-on") === null && document.querySelector(".banner.info")?.textContent?.includes("You left Focus.") === true && [...document.querySelectorAll(".banner.info button")].some(b => b.textContent?.trim() === "Go back")`)).toBe(true);
    } finally {
      if (unlistRestoreId !== null) {
        await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: unlistRestoreId }).catch(() => {});
      }
      await adminAsk("DELETE", `/api/v1/atoms/${fileA}/draft`).catch(() => {});
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
      await leaveAndRemove(dirA, dirB);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("UX10: multi-select Info panel uses Cancel instead of Clear", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "MultiCancelDir", type: "atom.folder" } })).id;
    const a = (await atom!.kernel.create({ parent_id: dir, doc: { name: "one.txt", type: "atom.file.text", text: "1" } })).id;
    const b = (await atom!.kernel.create({ parent_id: dir, doc: { name: "two.txt", type: "atom.file.text", text: "2" } })).id;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${dir}`);
      expect(await clickWhen(page!, `document.querySelector('[data-list-id="${a}"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('[data-list-id="${b}"]') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-list-id="${b}"]').dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }))`);
      expect(await page!.until(`document.querySelector("#atoms-info-pane") !== null || document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
      if (!(await page!.evaluate<boolean>(`document.querySelector("#atoms-info-pane") !== null`))) {
        expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
      }
      expect(await page!.until(`document.querySelector("#atoms-info-pane")?.textContent?.includes("2 selected") ?? false`)).toBe(true);
      const labels = await page!.evaluate<string[]>(`[...document.querySelectorAll("#atoms-info-pane .row-title")].map(el => el.textContent?.trim() ?? "")`);
      expect(labels).toContain("Cancel");
      expect(labels).not.toContain("Clear");
    } finally {
      await leaveAndRemove(dir);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
    }
  }, 60_000);

  test("UX10 MK8: Atoms More menu is an anchored ActionMenu with menuitemradio on desktop/tablet and phone action sheet on phone", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "MoreMenuDir", type: "atom.folder" } })).id;
    await atom!.kernel.create({ parent_id: dir, doc: { name: "alpha.txt", type: "atom.file.text", text: "a" } });
    try {
      for (const width of [1440, 820]) {
        await setViewport(width, 900, { touch: false });
        await page!.go(`${origin}/atoms/${dir}`);
        expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
        expect(await page!.until(`document.querySelector('.atom-menu[role="menu"]') !== null`)).toBe(true);
        const info = await page!.evaluate<{ hasDialog: boolean; radios: number; checked: string; anchored: boolean; items: string[] }>(`(() => {
          const menu = document.querySelector('.atom-menu[role="menu"]');
          const btn = document.querySelector('.top-bar button[aria-label="More"]').getBoundingClientRect();
          const rc = menu.getBoundingClientRect();
          const radios = [...menu.querySelectorAll('[role="menuitemradio"]')];
          const checked = radios.find(el => el.getAttribute("aria-checked") === "true")?.textContent?.trim() ?? "";
          return {
            hasDialog: Boolean(document.querySelector('dialog.scrim[open]')),
            radios: radios.length,
            checked,
            anchored: rc.top >= btn.bottom - 2 && Math.abs(rc.right - btn.right) <= 24,
            items: [...menu.querySelectorAll('button')].map(b => b.textContent?.trim() ?? ""),
          };
        })()`);
        expect([width, info.hasDialog, info.radios, info.anchored]).toEqual([width, false, 3, true]);
        expect(info.checked).toContain("Name");
        expect(info.items.some(t => t.includes("system atoms"))).toBe(true);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await page!.until(`document.querySelector('.atom-menu[role="menu"]') === null`)).toBe(true);
        await expectFocus(page!, `document.activeElement?.getAttribute("aria-label") === "More"`);
      }

      // Phone: same bottom action sheet as New and a row's "…" (radiogroup/radio, no menu role, no Bin icon).
      await setViewport(390, 844, { touch: true });
      await page!.go(`${origin}/atoms/${dir}`);
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') !== null`)).toBe(true);
      const phoneInfo = await page!.evaluate<{ hasMenuRole: boolean; hasRadioGroup: boolean; radios: number; checked: string; binHasIcon: boolean }>(`(() => {
        const dlg = document.querySelector('dialog.atom-phone-sheet[open]');
        const radios = [...dlg.querySelectorAll('[role="radio"]')];
        const binBtn = [...dlg.querySelectorAll('button')].find(b => b.textContent?.trim() === "Bin");
        return {
          hasMenuRole: dlg.querySelector('[role="menu"]') !== null,
          hasRadioGroup: dlg.querySelector('[role="radiogroup"]') !== null,
          radios: radios.length,
          checked: radios.find(el => el.getAttribute("aria-checked") === "true")?.textContent?.trim() ?? "",
          binHasIcon: Boolean(binBtn?.querySelector('.atom-phone-sheet-icon')),
        };
      })()`);
      expect(phoneInfo).toEqual({
        hasMenuRole: false,
        hasRadioGroup: true,
        radios: 3,
        checked: expect.stringContaining("Name"),
        binHasIcon: false,
      });
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') === null`)).toBe(true);
      await expectFocus(page!, `document.activeElement?.getAttribute("aria-label") === "More"`);
    } finally {
      await leaveAndRemove(dir);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("UX4, UX7: Explorer, Columns, and List chosen rows fill edge to edge square with zero dividers and visible inset focus ring", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "chosen-row-views", type: "atom.folder" } })).id;
    try {
      await atom!.kernel.create({ parent_id: dir, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "a" } });
      const beta = (await atom!.kernel.create({ parent_id: dir, doc: { name: "Beta.md", type: "atom.file.markdown", text: "b" } })).id;
      await atom!.kernel.create({ parent_id: dir, doc: { name: "Gamma.md", type: "atom.file.markdown", text: "c" } });

      await setViewport(1280, 800, { touch: false });

      // 1) Explorer tree
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${beta}`);
      expect(await page!.until(`document.querySelector('.tree-row.selected[data-tree-id="${beta}"]') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('.tree-row.selected[data-tree-id="${beta}"]').focus()`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      expect(await page!.until(`document.activeElement?.matches('.tree-row.selected') === true`)).toBe(true);
      const tree = await page!.evaluate<{ radius: string; bt: string; bb: string; before: string; leftDiff: number; rightDiff: number; outlineStyle: string; outlineWidth: string; outlineOffset: string }>(`(() => {
        const row = document.querySelector('.tree-row.selected');
        const pane = row.closest('.vlist');
        const box = pane.getBoundingClientRect();
        const innerLeft = box.left + pane.clientLeft;
        const innerRight = innerLeft + pane.clientWidth;
        const r = row.getBoundingClientRect();
        const cs = getComputedStyle(row);
        return {
          radius: cs.borderRadius, bt: cs.borderTopWidth, bb: cs.borderBottomWidth,
          before: getComputedStyle(row, '::before').content,
          leftDiff: Math.abs(r.left - innerLeft),
          rightDiff: Math.abs(r.right - innerRight),
          outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineOffset: cs.outlineOffset,
        };
      })()`);
      expect(tree.radius).toBe("0px");
      expect(tree.bt).toBe("0px");
      expect(tree.bb).toBe("0px");
      expect(tree.before).toBe("none");
      expect(tree.leftDiff).toBeLessThanOrEqual(1);
      expect(tree.rightDiff).toBeLessThanOrEqual(1);
      expect([tree.outlineStyle, tree.outlineWidth, tree.outlineOffset]).toEqual(["solid", "3px", "-3px"]);

      // 2) Columns
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${dir}`);
      expect(await clickWhen(page!, `[...document.querySelectorAll('.col-row')].find(r => r.textContent?.includes("Beta.md"))`)).toBe(true);
      expect(await page!.until(`document.querySelector('.col-row-wrap.selected') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('.col-row-wrap.selected .col-row').focus()`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      expect(await page!.until(`document.activeElement?.closest('.col-row-wrap.selected') !== null`)).toBe(true);
      const col = await page!.evaluate<{ wrapRadius: string; rowRadius: string; bt: string; bb: string; before: string; outlineStyle: string; outlineWidth: string; outlineOffset: string }>(`(() => {
        const wrap = document.querySelector('.col-row-wrap.selected');
        const row = wrap.querySelector('.col-row');
        const ws = getComputedStyle(wrap);
        const rs = getComputedStyle(row);
        return {
          wrapRadius: ws.borderRadius, rowRadius: rs.borderRadius, bt: ws.borderTopWidth, bb: ws.borderBottomWidth,
          before: getComputedStyle(wrap, '::before').content,
          outlineStyle: ws.outlineStyle, outlineWidth: ws.outlineWidth, outlineOffset: ws.outlineOffset,
        };
      })()`);
      expect(col.wrapRadius).toBe("0px");
      expect(col.rowRadius).toBe("0px");
      expect(col.bt).toBe("0px");
      expect(col.bb).toBe("0px");
      expect(col.before).toBe("none");
      expect([col.outlineStyle, col.outlineWidth, col.outlineOffset]).toEqual(["solid", "3px", "-3px"]);

      // 3) List
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${dir}`);
      expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Beta.md"))`)).toBe(true);
      expect(await page!.until(`document.querySelector('.atoms-list-row.selected') !== null`)).toBe(true);
      // The longest date with its time stands in the Changed column, uncut, in any machine's own font.
      const [dateWidth, dateSeen] = await page!.evaluate<[number, number]>(`(() => {
        const cell = document.querySelector('.atoms-list-row .col-changed');
        const kept = cell.firstChild.data;
        cell.firstChild.data = "September 28, 2026 at 10:48 AM";
        const seen = [cell.scrollWidth, cell.clientWidth];
        cell.firstChild.data = kept;
        return seen;
      })()`);
      expect(dateWidth).toBeLessThanOrEqual(dateSeen);
      await page!.evaluate(`document.querySelector('.atoms-list-row.selected').focus()`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      expect(await page!.until(`document.activeElement?.matches('.atoms-list-row.selected') === true`)).toBe(true);
      const list = await page!.evaluate<{ radius: string; bt: string; bb: string; before: string; leftDiff: number; rightDiff: number; outlineStyle: string; outlineWidth: string; outlineOffset: string }>(`(() => {
        const row = document.querySelector('.atoms-list-row.selected');
        const pane = row.closest('.vlist');
        const box = pane.getBoundingClientRect();
        const innerLeft = box.left + pane.clientLeft;
        const innerRight = innerLeft + pane.clientWidth;
        const r = row.getBoundingClientRect();
        const cs = getComputedStyle(row);
        return {
          radius: cs.borderRadius, bt: cs.borderTopWidth, bb: cs.borderBottomWidth,
          before: getComputedStyle(row, '::before').content,
          leftDiff: Math.abs(r.left - innerLeft),
          rightDiff: Math.abs(r.right - innerRight),
          outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineOffset: cs.outlineOffset,
        };
      })()`);
      expect(list.radius).toBe("0px");
      expect(list.bt).toBe("0px");
      expect(list.bb).toBe("0px");
      expect(list.before).toBe("none");
      expect(list.leftDiff).toBeLessThanOrEqual(1);
      expect(list.rightDiff).toBeLessThanOrEqual(1);
      expect([list.outlineStyle, list.outlineWidth, list.outlineOffset]).toEqual(["solid", "3px", "-3px"]);

      // 4) Forced colors + dark: Explorer, Columns, and List chosen rows use SelectedItem / SelectedItemText (incl. dots & ring).
      await page!.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "forced-colors", value: "active" },
        ],
      });
      try {
        const readFc = (sel: string, ringSel: string) =>
          page!.evaluate<{ expBg: string; expFg: string; bg: string; fg: string; ring: string; dotsFg: string; dotsBg: string }>(`(() => {
            const p = document.createElement("span");
            p.style.cssText = "forced-color-adjust:none;background:SelectedItem;color:SelectedItemText";
            document.body.append(p);
            const ps = getComputedStyle(p);
            const expBg = ps.backgroundColor, expFg = ps.color;
            p.remove();
            const row = document.querySelector(${JSON.stringify(sel)});
            const rs = getComputedStyle(row);
            const ringEl = document.querySelector(${JSON.stringify(ringSel)}) || row;
            const dots = row.querySelector(".row-dots-btn");
            const ds = dots ? getComputedStyle(dots) : null;
            return {
              expBg, expFg,
              bg: rs.backgroundColor, fg: rs.color,
              ring: getComputedStyle(ringEl).outlineColor,
              dotsFg: ds ? ds.color : expFg,
              dotsBg: ds ? ds.backgroundColor : expBg,
            };
          })()`);

        // List (already open)
        const listFc = await readFc(".atoms-list-row.selected", ".atoms-list-row.selected");
        expect([listFc.bg, listFc.fg, listFc.ring, listFc.dotsFg]).toEqual([listFc.expBg, listFc.expFg, listFc.expFg, listFc.expFg]);

        // Explorer
        expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
        await page!.go(`${origin}/atoms/${beta}`);
        expect(await page!.until(`document.querySelector('.tree-row.selected[data-tree-id="${beta}"]') !== null`)).toBe(true);
        await page!.evaluate(`document.querySelector('.tree-row.selected[data-tree-id="${beta}"]').focus()`);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        expect(await page!.until(`document.activeElement?.matches('.tree-row.selected') === true`)).toBe(true);
        const treeFc = await readFc(".tree-row.selected", ".tree-row.selected");
        expect([treeFc.bg, treeFc.fg, treeFc.ring, treeFc.dotsFg]).toEqual([treeFc.expBg, treeFc.expFg, treeFc.expFg, treeFc.expFg]);

        // Columns (ring goes round .col-row-wrap)
        expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
        await page!.go(`${origin}/atoms/${dir}`);
        expect(await clickWhen(page!, `[...document.querySelectorAll('.col-row')].find(r => r.textContent?.includes("Beta.md"))`)).toBe(true);
        expect(await page!.until(`document.querySelector('.col-row-wrap.selected') !== null`)).toBe(true);
        await page!.evaluate(`document.querySelector('.col-row-wrap.selected .col-row').focus()`);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        expect(await page!.until(`document.activeElement?.closest('.col-row-wrap.selected') !== null`)).toBe(true);
        const colFc = await readFc(".col-row-wrap.selected", ".col-row-wrap.selected");
        expect([colFc.bg, colFc.fg, colFc.ring, colFc.dotsFg]).toEqual([colFc.expBg, colFc.expFg, colFc.expFg, colFc.expFg]);
      } finally {
        await page!.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: "light" },
            { name: "forced-colors", value: "none" },
          ],
        });
      }
    } finally {
      await leaveAndRemove(dir);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("UX4, UX7: Columns first level (system atoms shown) fills chosen row, keeps ring on row and Bin, and stays readable in dark forced-colors", async () => {
    await setViewport(1280, 800, { touch: false });
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" }, show_system_atoms: true })).status).toBe(200);
    try {
      await page!.go(`${origin}/atoms`);
      expect(await page!.until(`document.querySelector('.first-level .col-row') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('.first-level .col-row').focus()`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      expect(await page!.until(`document.activeElement?.matches('.first-level .col-row.selected') === true`)).toBe(true);
      const norm = await page!.evaluate<{ bg: string; selBg: string; style: string; width: string; offset: string }>(`(() => {
        const probe = document.createElement("span");
        probe.style.background = "var(--selected-row)";
        document.body.append(probe);
        const selBg = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const row = document.querySelector(".first-level .col-row.selected");
        const cs = getComputedStyle(row);
        return { bg: cs.backgroundColor, selBg, style: cs.outlineStyle, width: cs.outlineWidth, offset: cs.outlineOffset };
      })()`);
      expect(norm.bg).toBe(norm.selBg);
      expect([norm.style, norm.width, norm.offset]).toEqual(["solid", "3px", "-3px"]);

      // Tab to Bin in first level and confirm ring is visible there too.
      const binRow = await page!.evaluate<{ found: boolean }>(`(() => {
        const b = [...document.querySelectorAll('.first-level .col-row')].find(el => el.textContent?.trim() === "Bin");
        return { found: Boolean(b) };
      })()`);
      expect(binRow.found).toBe(true);
      for (let i = 0; i < 16; i++) {
        if (await page!.evaluate<boolean>(`document.activeElement?.textContent?.trim() === "Bin"`)) break;
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      }
      await expectFocus(page!, `document.activeElement?.textContent?.trim() === "Bin"`, { label: "Tab reaches Bin in Columns first level" });
      expect(await page!.evaluate<string[]>(`(() => { const el = [...document.querySelectorAll('.first-level .col-row')].find(r => r.textContent?.trim() === "Bin"); const cs = getComputedStyle(el); return [cs.outlineStyle, cs.outlineWidth, cs.outlineOffset]; })()`)).toEqual(["solid", "3px", "-3px"]);

      // Re-focus chosen row and verify dark forced-colors fill, text, and ring.
      await page!.evaluate(`document.querySelector('.first-level .col-row.selected').focus()`);
      await page!.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "forced-colors", value: "active" },
        ],
      });
      try {
        const fc = await page!.evaluate<{ expBg: string; expFg: string; bg: string; fg: string; ring: string }>(`(() => {
          const p = document.createElement("span");
          p.style.cssText = "forced-color-adjust:none;background:SelectedItem;color:SelectedItemText";
          document.body.append(p);
          const ps = getComputedStyle(p);
          const expBg = ps.backgroundColor, expFg = ps.color;
          p.remove();
          const row = document.querySelector(".first-level .col-row.selected");
          const cs = getComputedStyle(row);
          return { expBg, expFg, bg: cs.backgroundColor, fg: cs.color, ring: cs.outlineColor };
        })()`);
        expect([fc.bg, fc.fg, fc.ring]).toEqual([fc.expBg, fc.expFg, fc.expFg]);
      } finally {
        await page!.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: "light" },
            { name: "forced-colors", value: "none" },
          ],
        });
      }
    } finally {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" }, show_system_atoms: false });
    }
  }, 45_000);

  test("UX5: sorted folder reload drops old rows on 403/404 across every view and keeps them only on retryable errors", async () => {
    const dir = ids.walk!;
    try {
      const modes = [
        { view: "explorer", vp: { w: 1280, h: 800, touch: false } },
        { view: "columns", vp: { w: 1280, h: 800, touch: false } },
        { view: "list", vp: { w: 1280, h: 800, touch: false } },
        { view: "tiles", vp: { w: 1280, h: 800, touch: false } },
        { view: "list", vp: { w: 390, h: 844, touch: true } },
      ] as const;

      const switchToChanged = async (isPhone: boolean) => {
        expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="More"]')`)).toBe(true);
        const sel = isPhone
          ? `[...document.querySelectorAll('dialog.atom-phone-sheet [role="radio"]')].find(b => b.textContent?.includes("Last changed"))`
          : `[...document.querySelectorAll('[role="menu"] [role="menuitemradio"]')].find(b => b.textContent?.includes("Last changed"))`;
        expect(await clickWhen(page!, sel)).toBe(true);
      };

      for (const mode of modes) {
        await setViewport(mode.vp.w, mode.vp.h, { touch: mode.vp.touch });
        for (const errStatus of [403, 404] as const) {
          expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: mode.view, atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
          await page!.go(`${origin}/`);
          await page!.go(`${origin}/atoms/${dir}`);
          expect(await page!.until(`document.body.innerText.includes("md-000.md") && document.body.innerText.includes("md-001.md")`)).toBe(true);

          await page!.evaluate(`(() => {
            window.__sortedErr = ${errStatus};
            window.__sortedHits = 0;
            window.__origSortFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
              const u = new URL(url, location.origin);
              if (u.pathname === "/api/v1/atoms/${dir}/children" && (init?.method ?? "GET").toUpperCase() === "GET") {
                window.__sortedHits++;
                return new Response(JSON.stringify({ error: window.__sortedErr === 403 ? "permission.denied" : "atom.not_found" }), {
                  status: window.__sortedErr,
                  headers: { "content-type": "application/json" },
                });
              }
              return window.__origSortFetch(input, init);
            };
          })()`);
          try {
            await switchToChanged(mode.vp.touch);
            expect(await page!.until(`window.__sortedHits >= 1`)).toBe(true);
            expect(
              await page!.until(
                `!/md-\\d{3}\\.md/.test(document.body.innerText)`,
              ),
              `${mode.view} @ ${mode.vp.w} cleared stale rows on ${errStatus}`,
            ).toBe(true);
            const hasRetry = await page!.evaluate<boolean>(
              `[...document.querySelectorAll(".main button")].some(b => !b.closest(".inspector-links") && b.textContent?.trim() === "Try again")`,
            );
            expect([mode.view, mode.vp.w, errStatus, hasRetry]).toEqual([mode.view, mode.vp.w, errStatus, false]);
          } finally {
            await page!.evaluate(`if (window.__origSortFetch) { window.fetch = window.__origSortFetch; delete window.__origSortFetch; }`);
          }
        }
      }

      // Retryable 503 on sorted reload in Explorer keeps prior rows visible and offers Try again.
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.go(`${origin}/atoms/${dir}`);
      expect(await page!.until(`document.body.innerText.includes("md-000.md")`)).toBe(true);
      await page!.evaluate(`(() => {
        window.__sortedHits = 0;
        window.__origSortFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const u = new URL(url, location.origin);
          if (u.pathname === "/api/v1/atoms/${dir}/children" && (init?.method ?? "GET").toUpperCase() === "GET") {
            window.__sortedHits++;
            return new Response(JSON.stringify({ error: "store.busy" }), { status: 503, headers: { "content-type": "application/json" } });
          }
          return window.__origSortFetch(input, init);
        };
      })()`);
      try {
        await switchToChanged(false);
        expect(await page!.until(`window.__sortedHits >= 1`)).toBe(true);
        expect(await page!.until(`[...document.querySelectorAll(".main button")].some(b => b.textContent?.trim() === "Try again")`)).toBe(true);
        expect(await page!.evaluate<boolean>(`/md-\\d{3}\\.md/.test(document.body.innerText)`)).toBe(true);
      } finally {
        await page!.evaluate(`if (window.__origSortFetch) { window.fetch = window.__origSortFetch; delete window.__origSortFetch; }`);
      }
    } finally {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
      await setViewport(1280, 800, { touch: false });
    }
  }, 90_000);

  test("UX9, MK13: phone back label sanitizes parent name via plainShown and invisible atom names show Untitled", async () => {
    const above = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "Above\u202e\u0007", type: "atom.folder" } })).id;
    const inside = (await atom!.kernel.create({ parent_id: above, doc: { name: "Inside", type: "atom.folder" } })).id;
    const blank = (await atom!.kernel.create({ parent_id: above, doc: { name: "\u200b\u2800", type: "atom.file.markdown", text: "x" } })).id;
    try {
      await setViewport(390, 844, { touch: true });
      await page!.go(`${origin}/atoms/${above}`);
      expect(await page!.until(`document.querySelector('[data-live-id="${blank}"]') !== null`)).toBe(true);
      const blankText = await page!.evaluate<string>(`document.querySelector('[data-live-id="${blank}"] .phone-atom-name')?.textContent?.trim() ?? ""`);
      expect(blankText).toBe("Untitled");

      await page!.go(`${origin}/atoms/${inside}`);
      expect(await page!.until(`document.querySelector('.top-bar-start button') !== null`)).toBe(true);
      const backLabel = await page!.evaluate<string>(`document.querySelector('.top-bar-start button')?.getAttribute("aria-label") ?? document.querySelector('.top-bar-start button')?.textContent ?? ""`);
      expect(backLabel).toContain("‹U+202E›");
      expect(backLabel).toContain("␇");
      expect(backLabel).not.toContain("\u202e");
      expect(backLabel).not.toContain("\u0007");
    } finally {
      await leaveAndRemove(above);
      await setViewport(1280, 800, { touch: false });
    }
  }, 60_000);

  test("UX15: empty first page with next steps forward automatically, shows EmptyMore, retries failures, handles 403/404, and preserves rows on empty live refresh", async () => {
    const dir = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "StepEmpty", type: "atom.folder" } })).id;
    const vis = (await atom!.kernel.create({ parent_id: dir, doc: { name: "z-visible.md", type: "atom.file.markdown", text: "found" } })).id;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/`);
      await page!.evaluate(`(() => {
        window.__stepCalls = 0;
        window.__origStepFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const u = new URL(url, location.origin);
          if (u.pathname === "/api/v1/atoms/${dir}/children") {
            window.__stepCalls++;
            if (window.__stepCalls === 1) {
              return new Response(JSON.stringify({ atoms: [], next: "empty-p1" }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (u.searchParams.get("after") === "empty-p1") {
              return window.__origStepFetch(u.pathname + "?fields=light", init);
            }
          }
          return window.__origStepFetch(input, init);
        };
        history.pushState({}, "", "/atoms/${dir}");
        window.dispatchEvent(new PopStateEvent("popstate"));
      })()`);
      expect(await page!.until(`document.querySelector('[data-live-id="${vis}"]') !== null`)).toBe(true);
      expect(await page!.evaluate<number>(`window.__stepCalls`)).toBeGreaterThanOrEqual(2);
      expect(await page!.evaluate<boolean>(`document.body.innerText.includes("This folder is empty")`)).toBe(false);

      // When 10 consecutive pages remain empty with next != null, show EmptyMore (never "This folder is empty");
      // clicking Load more through 10 more empty pages announces it; a 500 shows Banner "Try again" without "Load more".
      const dir2 = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "AllEmptyNext", type: "atom.folder" } })).id;
      try {
        await page!.evaluate(`(() => {
          window.__stillEmptyCalls = 0;
          window.__failEmptyMore = false;
          window.__return404More = false;
          window.__returnEmptyEnd = false;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const u = new URL(url, location.origin);
            if (u.pathname === "/api/v1/atoms/${dir2}/children") {
              if (window.__return404More) {
                return new Response(JSON.stringify({ error: "atom.not_found" }), { status: 404, headers: { "content-type": "application/json" } });
              }
              if (window.__failEmptyMore) {
                return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
              }
              if (window.__returnEmptyEnd) {
                return new Response(JSON.stringify({ atoms: [], next: null }), { status: 200, headers: { "content-type": "application/json" } });
              }
              window.__stillEmptyCalls++;
              return new Response(JSON.stringify({ atoms: [], next: "more-" + window.__stillEmptyCalls }), { status: 200, headers: { "content-type": "application/json" } });
            }
            return window.__origStepFetch(input, init);
          };
          history.pushState({}, "", "/atoms/${dir2}");
          window.dispatchEvent(new PopStateEvent("popstate"));
        })()`);
        expect(await page!.until(`window.__stillEmptyCalls === 10`)).toBe(true);
        expect(await page!.until(`document.body.innerText.includes("Nothing to show yet") && document.body.innerText.includes("There may be more in this folder.")`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.body.innerText.includes("This folder is empty")`)).toBe(false);
        expect(await clickWhen(page!, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Load more")`)).toBe(true);
        expect(await page!.until(`window.__stillEmptyCalls === 20`)).toBe(true);
        expect(await page!.until(`document.querySelector(".shell-said")?.textContent?.includes("Still nothing to show. There may be more.") === true`)).toBe(true);

        // Failure on EmptyMore shows Banner "Try again" and omits "Load more"; retrying keeps Banner + busy spinner and announces repeat failure.
        await page!.evaluate(`(() => {
          window.__failEmptyMore = true;
          window.__holdEmptyRetry = false;
          const prev = window.fetch;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (new URL(url, location.origin).pathname === "/api/v1/atoms/${dir2}/children" && window.__holdEmptyRetry) {
              await new Promise(r => { window.__releaseEmptyRetry = r; });
            }
            return prev(input, init);
          };
        })()`);
        expect(await clickWhen(page!, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Load more")`)).toBe(true);
        expect(await page!.until(`[...document.querySelectorAll(".atoms-more .banner.failure button")].some(b => b.textContent?.trim() === "Try again")`)).toBe(true);
        expect(await page!.evaluate<boolean>(`[...document.querySelectorAll(".atoms-more button")].some(b => b.textContent?.trim() === "Load more")`)).toBe(false);
        await page!.evaluate(`window.__holdEmptyRetry = true`);
        expect(await clickWhen(page!, `document.querySelector(".atoms-more .banner.failure button")`)).toBe(true);
        expect(await page!.until(`document.querySelector(".atoms-more .banner.failure button")?.getAttribute("aria-busy") === "true"`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.body.innerText.includes("Nothing to show yet")`)).toBe(false);
        await page!.evaluate(`window.__holdEmptyRetry = false; window.__releaseEmptyRetry?.()`);
        expect(await page!.until(`document.querySelector(".shell-said")?.textContent?.includes("Still didn't load.") === true`)).toBe(true);

        // Explorer tree shows tree-failed-row on moreError (switch views in-SPA so window.fetch stays installed).
        expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
        expect(await page!.until(`document.querySelector('.explorer-tree .tree-failed-row button')?.textContent?.trim() === "Try again"`)).toBe(true);

        // UX4, UX15: pressing Load more by keyboard onto an empty final page moves focus to h1.
        expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
        await page!.evaluate(`window.__failEmptyMore = false; window.__returnEmptyEnd = false; window.__stillEmptyCalls = 0;`);
        expect(await clickWhen(page!, `document.querySelector(".atoms-more .banner.failure button")`)).toBe(true);
        expect(await page!.until(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Load more")`)).toBe(true);
        await page!.evaluate(`(() => {
          window.__returnEmptyEnd = true;
          [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Load more")?.focus();
        })()`);
        await expectFocus(page!, `document.activeElement?.textContent?.trim() === "Load more"`, { label: "Load more focused before Enter" });
        await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        expect(await page!.until(`document.body.innerText.includes("This folder is empty")`)).toBe(true);
        await expectFocus(page!, `document.activeElement?.tagName === "H1"`, { label: "EmptyMore focuses h1 on empty final page" });
      } finally {
        await leaveAndRemove(dir2);
      }
      // loadMoreFolder 404 clears previously loaded rows.
      const dir3 = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "DropOn404", type: "atom.folder" } })).id;
      const keep = (await atom!.kernel.create({ parent_id: dir3, doc: { name: "kept.md", type: "atom.file.markdown", text: "ok" } })).id;
      try {
        await page!.evaluate(`(() => {
          window.__d3Mode = "first";
          window.__origStepFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const u = new URL(url, location.origin);
            if (u.pathname === "/api/v1/atoms/${dir3}/children") {
              if (u.searchParams.get("after") === null) {
                const real = await window.__origStepFetch(input, init);
                const data = await real.json();
                return new Response(JSON.stringify({ ...data, next: "p2" }), { status: 200, headers: { "content-type": "application/json" } });
              }
              if (window.__d3Mode === "first") {
                await new Promise(r => { window.__d3Release = r; });
              }
              return new Response(JSON.stringify({ error: "atom.not_found" }), { status: 404, headers: { "content-type": "application/json" } });
            }
            return window.__origStepFetch(input, init);
          };
          history.pushState({}, "", "/atoms/${dir3}");
          window.dispatchEvent(new PopStateEvent("popstate"));
        })()`);
        expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
        expect(await page!.until(`document.querySelector('[data-live-id="${keep}"]') !== null`)).toBe(true);
        await page!.evaluate(`window.__d3Mode = "404"; window.__d3Release?.();`);
        await page!.evaluate(`[...document.querySelectorAll(".atoms-more button")].find(b => b.textContent?.trim() === "Load more")?.click()`);
        expect(await page!.until(`document.querySelector('[data-live-id="${keep}"]') === null`)).toBe(true);
      } finally {
        await leaveAndRemove(dir3);
      }
      // Live refresh whose pages come empty while next !== null preserves currently shown rows.
      const dir4 = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "LiveEmptyKeep", type: "atom.folder" } })).id;
      const shown = (await atom!.kernel.create({ parent_id: dir4, doc: { name: "stay.md", type: "atom.file.markdown", text: "ok" } })).id;
      try {
        await page!.evaluate(`(() => {
          window.__d4Empty = false;
          window.__origStepFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const u = new URL(url, location.origin);
            if (u.pathname === "/api/v1/atoms/${dir4}/children" && window.__d4Empty) {
              return new Response(JSON.stringify({ atoms: [], next: "still-more" }), { status: 200, headers: { "content-type": "application/json" } });
            }
            return window.__origStepFetch(input, init);
          };
          history.pushState({}, "", "/atoms/${dir4}");
          window.dispatchEvent(new PopStateEvent("popstate"));
        })()`);
        expect(await page!.until(`document.querySelector('[data-live-id="${shown}"]') !== null`)).toBe(true);
        await page!.evaluate(`window.__d4Empty = true`);
        await atom!.kernel.create({ parent_id: dir4, doc: { name: "trigger.md", type: "atom.file.markdown", text: "t" } });
        await nextFrames(page!, 6);
        expect(await page!.evaluate<boolean>(`document.querySelector('[data-live-id="${shown}"]') !== null`)).toBe(true);
      } finally {
        await leaveAndRemove(dir4);
      }
    } finally {
      await page!.evaluate(`if (window.__origStepFetch) { window.fetch = window.__origStepFetch; delete window.__origStepFetch; }`);
      await leaveAndRemove(dir);
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
    }
  }, 60_000);

  test("UX9: directory whose user's name is U+2800 renders Someone else", async () => {
    const k = atom!.kernel;
    const usersId = (await k.byUrn("users"))!.id;
    const userdirsId = (await k.byUrn("userdirs"))!.id;
    const invisUser = (await k.create({ parent_id: usersId, doc: { name: "\u2800", type: "atom.user" } })).id;
    const invisDir = (await k.create({ parent_id: userdirsId, doc: { name: invisUser, type: "atom.user.directory" } })).id;
    try {
      await setViewport(1280, 800, { touch: false });
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { show_system_atoms: true, atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${userdirsId}`);
      expect(await page!.until(`document.querySelector('[data-live-id="${invisDir}"]') !== null`)).toBe(true);
      expect(await page!.until(`document.querySelector('[data-live-id="${invisDir}"]')?.textContent?.includes("Someone else") === true`)).toBe(true);
      const rowText = await page!.evaluate<string>(`document.querySelector('[data-live-id="${invisDir}"]')?.textContent ?? ""`);
      expect(rowText).not.toContain(invisUser);
    } finally {
      await leaveAndRemove(invisDir);
      await leaveAndRemove(invisUser);
      await adminAsk("PUT", "/api/v1/me/prefs", { show_system_atoms: false, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
    }
  }, 30_000);
});

test("UX10: personLabelOf handles confusable Cyrillic/Greek, combining marks, U+2800, and reserved labels", async () => {
  const restore = installShellGlobals();
  try {
    const MOD = "../shell/changed-by";
    const { personLabelOf } = (await import(MOD)) as { personLabelOf: (raw: string) => string };
    // Cyrillic У (U+0423) / у (U+0443) -> y; Cyrillic х (U+0445) -> x; combining acute; U+2800 blank.
    expect(personLabelOf("Y\u043Eu")).toBe("Y\u043Eu (person)");
    expect(personLabelOf("\u0443ou")).toBe("\u0443ou (person)");
    expect(personLabelOf("Yo\u0301u")).toBe("Yo\u0301u (person)");
    expect(personLabelOf("You\u2800")).toBe("You (person)");
    expect(personLabelOf("\u2800\u200B ")).toBe("Someone else");
    // Greek upsilon υ treated as both u and y.
    expect(personLabelOf("Yo\u03c5")).toBe("Yo\u03c5 (person)");
    expect(personLabelOf("\u03c5ou")).toBe("\u03c5ou (person)");
    // Both letters of "You" as upsilon, and a mark at its end.
    expect(personLabelOf("\u03a5o\u03c5")).toBe("\u03a5o\u03c5 (person)");
    expect(personLabelOf("You.")).toBe("You. (person)");
    // Non-reserved ordinary name stays untouched.
    expect(personLabelOf("Yusuf")).toBe("Yusuf");
    expect(personLabelOf("Mira Y.")).toBe("Mira Y.");
    expect(personLabelOf("Mira")).toBe("Mira");
  } finally {
    restore();
  }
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

test("UX9, UX19: empty-visible atom names fall back to Untitled and Avatar initials fall back to ?", async () => {
  const restore = installShellGlobals();
  try {
    const NAMES_MOD = "../shell/names";
    const HELD_MOD = "../shell/held-title";
    const SHOWN_MOD = "../shared/shown";
    const COMP_MOD = "../shell/ui/components";
    const { nameOf } = (await import(NAMES_MOD)) as { nameOf: (a: { id: string; name: string; type: string }) => string };
    const { heldAtomLabel } = (await import(HELD_MOD)) as { heldAtomLabel: (a: { id: string; name: string; type: string }) => string };
    const { nameOrUntitled } = (await import(SHOWN_MOD)) as { nameOrUntitled: (raw: string | null | undefined) => string };
    const { Avatar } = (await import(COMP_MOD)) as { Avatar: (p: { name: string | undefined }) => { props: { children: string } } };

    for (const raw of ["", "   ", "\u200b\u200c\u200d", "\u2800", "\u3164", "\u00ad", "\u202e"]) {
      expect([raw, nameOrUntitled(raw)]).toEqual([raw, "Untitled"]);
      expect([raw, nameOf({ id: "a1", name: raw, type: "atom.file.markdown" })]).toEqual([raw, "Untitled"]);
      expect([raw, heldAtomLabel({ id: "a1", name: raw, type: "atom.file.markdown" })]).toEqual([raw, "Untitled"]);
    }
    expect(nameOf({ id: "a2", name: "Plan\u202e\u0007", type: "atom.file.markdown" })).toBe("Plan\u202e\u0007");

    for (const raw of ["", "   ", "\u200b\u2800", "\u202e", "\u200b@atom.test"]) {
      expect([raw, Avatar({ name: raw }).props.children]).toEqual([raw, "?"]);
    }
    expect(Avatar({ name: "\u200bAda \u2800Lovelace" }).props.children).toBe("AL");
  } finally {
    restore();
  }
});

// LV6 (the-live-updates.md): VirtualList scroll anchoring in headless Chrome.
// Proves that when rows arrive or go above what is seen while scrolled past the top, the top
// visible row (or focused row, when visible) stays at the same screen position for both pane
// scroll (desktop Explorer/List) and window scroll (Phone), and never shifts when at the top.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, showPasswordSignIn, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "LV6: CI has no Chrome to check VirtualList scroll anchoring with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own password" };

let atom: Started | undefined;
let origin: string;
let adminCookie = "";
let adminGuard = "";
let rootDir: Id;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 6000, label = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    await Bun.sleep(40);
  }
}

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

async function resize(p: Page, width: number, height: number, mobile: boolean): Promise<void> {
  await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  const expectWide = width >= 700 && (height >= 500 || !mobile);
  expect(
    await p.until(
      `innerWidth === ${width} && innerHeight === ${height} && (!document.querySelector(".shell") || !!document.querySelector(${JSON.stringify(expectWide ? ".shell.wide" : ".shell.narrow")}))`,
    ),
  ).toBe(true);
}

async function goLive(p: Page, url: string): Promise<void> {
  const before = atom!.watch.watchCount;
  await p.go(url);
  await waitFor(async () => atom!.watch.watchCount, n => n > before, 5000, `live watch ready after ${url}`);
}

async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.go(`${origin}/`);
  await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.sign-in'))`), Boolean, 5000, "sign-in form");
  await showPasswordSignIn(p);
  const watchBefore = atom!.watch.watchCount;
  await p.evaluate(`(() => {
    const n = document.querySelector('input[name="name"]');
    const pw = document.querySelector('input[name="password"]');
    n.value = ${JSON.stringify(creds.name)};
    pw.value = ${JSON.stringify(creds.password)};
    n.dispatchEvent(new Event("input", { bubbles: true }));
    pw.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('button[type="submit"]').click();
  })()`);
  await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.shell'))`), Boolean, 5000, "shell mounted");
  await waitFor(async () => atom!.watch.watchCount, n => n > watchBefore, 5000, "live watch ready");
}

async function rowTop(p: Page, id: Id): Promise<number | null> {
  return p.evaluate<number | null>(
    `document.querySelector('[data-live-id="${id}"]')?.getBoundingClientRect().top ?? null`,
  );
}

describe("VirtualList scroll anchoring (LV6)", () => {
  beforeAll(async () => {
    if (chrome === null) return;
    atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
      watch: { batchMs: 30, lookMs: 200 },
    });
    origin = `http://localhost:${atom.port}`;
    const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
    expect(
      (
        await fetch(`${origin}/api/v1/setup`, {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({ code, ...ADMIN }),
        })
      ).status,
    ).toBe(201);
    const res = await fetch(`${origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(ADMIN),
    });
    expect(res.status).toBe(200);
    adminGuard = ((await res.json()) as { guard: string }).guard;
    adminCookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const me = await adminAsk("GET", "/api/v1/me");
    rootDir = me.body.directory as Id;
  }, 30_000);

  afterAll(async () => {
    await atom?.stop();
  });

  test("pane scroll: keeps visible/focused row stationary on inserts, deletes, anchor removal, and leaves top at 0", async () => {
    if (!chrome) return;
    const folderId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "anchor-pane", type: "atom.folder" } })).body.id as Id;
    const fileIds = new Map<string, Id>();
    for (let i = 1; i <= 40; i++) {
      const name = `F${String(i).padStart(2, "0")}.md`;
      const id = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name, type: "atom.file.markdown", text: `${name}\n` } })).body.id as Id;
      fileIds.set(name, id);
    }

    const p = await openChrome(chrome);
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, ADMIN);
      await goLive(p, `${origin}/atoms/${folderId}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('button[aria-label="List"]'))`), Boolean, 5000, "List button");
      await p.evaluate(`document.querySelector('button[aria-label="List"]').click()`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-list-grid [data-live-id="${fileIds.get("F01.md")}"]'))`),
        Boolean,
        5000,
        "List rows rendered",
      );

      // Scroll pane down past top and focus a visible row (F15.md).
      const targetId = fileIds.get("F15.md")!;
      const nextId = fileIds.get("F16.md")!;
      await p.evaluate(`(() => {
        const scroller = document.querySelector('.atoms-list-grid');
        scroller.scrollTop = 360;
        scroller.dispatchEvent(new Event("scroll"));
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${targetId}"]'))`), Boolean, 5000, "F15 mounted");
      await p.evaluate(`document.querySelector('[data-live-id="${targetId}"]').click()`);
      await nextFrames(p, 3);
      const beforeInsertTop = await rowTop(p, targetId);
      expect(beforeInsertTop).not.toBeNull();
      expect(await p.evaluate<number>(`document.querySelector('.atoms-list-grid').scrollTop`)).toBeGreaterThan(200);

      // Insert 3 rows above F15.md -> F15.md stays at the same screen top.
      const a01 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "A01.md", type: "atom.file.markdown", text: "a1\n" } })).body.id as Id;
      const a02 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "A02.md", type: "atom.file.markdown", text: "a2\n" } })).body.id as Id;
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "A03.md", type: "atom.file.markdown", text: "a3\n" } });
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-list-grid') && document.querySelector('.atoms-list-grid').scrollTop > 420)`),
        Boolean,
        5000,
        "pane scroll adjusted for 3 inserted rows",
      );
      await nextFrames(p, 2);
      const afterInsertTop = await rowTop(p, targetId);
      expect(afterInsertTop).not.toBeNull();
      expect(Math.abs(afterInsertTop! - beforeInsertTop!)).toBeLessThanOrEqual(2);

      // Delete 2 rows above F15.md -> F15.md stays at the same screen top.
      const scrollBeforeDelete = await p.evaluate<number>(`document.querySelector('.atoms-list-grid').scrollTop`);
      expect((await adminAsk("DELETE", `/api/v1/atoms/${a01}`)).status).toBe(200);
      expect((await adminAsk("DELETE", `/api/v1/atoms/${a02}`)).status).toBe(200);
      await waitFor(
        () => p.evaluate<number>(`document.querySelector('.atoms-list-grid').scrollTop`),
        st => st < scrollBeforeDelete - 30,
        5000,
        "pane scroll adjusted for 2 deleted rows",
      );
      await nextFrames(p, 2);
      const afterDeleteTop = await rowTop(p, targetId);
      expect(afterDeleteTop).not.toBeNull();
      expect(Math.abs(afterDeleteTop! - beforeInsertTop!)).toBeLessThanOrEqual(2);

      // Delete the anchored row itself (F15.md) while inserting A00.md above -> top surviving visible row stays put.
      const topSurviving = await p.evaluate<{ id: string; top: number }>(`(() => {
        const headerBottom = document.querySelector('.atoms-list-header')?.getBoundingClientRect().bottom ?? 0;
        const row = [...document.querySelectorAll('.atoms-list-grid [data-live-id]')].find(r => r.getBoundingClientRect().top >= headerBottom - 2 && r.dataset.liveId !== ${JSON.stringify(targetId)});
        return { id: row.dataset.liveId, top: row.getBoundingClientRect().top };
      })()`);
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "A00.md", type: "atom.file.markdown", text: "a0\n" } });
      expect((await adminAsk("DELETE", `/api/v1/atoms/${targetId}`)).status).toBe(200);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('[data-live-id="${targetId}"]')`), Boolean, 5000, "F15 removed");
      await nextFrames(p, 2);
      const topSurvivingAfter = await rowTop(p, topSurviving.id);
      expect(topSurvivingAfter).not.toBeNull();
      expect(Math.abs(topSurvivingAfter! - topSurviving.top)).toBeLessThanOrEqual(2);

      // At scrollTop === 0, inserting a new top row keeps scrollTop === 0 and shows the new row at top.
      await p.evaluate(`(() => {
        const scroller = document.querySelector('.atoms-list-grid');
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll"));
      })()`);
      await nextFrames(p, 2);
      const topFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "000-top.md", type: "atom.file.markdown", text: "top\n" } })).body.id as Id;
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${topFile}"]'))`), Boolean, 5000, "000-top.md visible");
      await nextFrames(p, 2);
      expect(await p.evaluate<number>(`document.querySelector('.atoms-list-grid').scrollTop`)).toBe(0);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${folderId}`);
      await p.close();
    }
  }, 60_000);

  test("window scroll (Phone): keeps top visible row stationary on inserts and deletes above", async () => {
    if (!chrome) return;
    const folderId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "anchor-phone", type: "atom.folder" } })).body.id as Id;
    const fileIds = new Map<string, Id>();
    for (let i = 1; i <= 40; i++) {
      const name = `P${String(i).padStart(2, "0")}.md`;
      const id = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name, type: "atom.file.markdown", text: `${name}\n` } })).body.id as Id;
      fileIds.set(name, id);
    }

    const p = await openChrome(chrome);
    try {
      await browserSignIn(p, ADMIN);
      await resize(p, 390, 844, true);
      await goLive(p, `${origin}/atoms/${folderId}`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.phone-vlist [data-live-id="${fileIds.get("P01.md")}"]'))`),
        Boolean,
        5000,
        "Phone list rendered",
      );

      // Scroll window down past the top.
      await p.evaluate(`window.scrollTo({ top: 700, behavior: "instant" }); window.dispatchEvent(new Event("scroll"));`);
      await nextFrames(p, 3);
      const targetId = fileIds.get("P12.md")!;
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${targetId}"]'))`), Boolean, 5000, "P12 mounted");
      const beforeInsertTop = await rowTop(p, targetId);
      const scrollBeforeInsert = await p.evaluate<number>(`window.scrollY`);
      expect(beforeInsertTop).not.toBeNull();
      expect(scrollBeforeInsert).toBeGreaterThan(400);

      // Insert 2 files above P12.md -> P12.md stays at the same screen top.
      const a1 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "A00a.md", type: "atom.file.markdown", text: "a\n" } })).body.id as Id;
      const a2 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "A00b.md", type: "atom.file.markdown", text: "b\n" } })).body.id as Id;
      await waitFor(
        () => p.evaluate<number>(`window.scrollY`),
        y => y > scrollBeforeInsert + 60,
        5000,
        "window scroll adjusted for 2 inserted rows",
      );
      await nextFrames(p, 2);
      const afterInsertTop = await rowTop(p, targetId);
      expect(afterInsertTop).not.toBeNull();
      expect(Math.abs(afterInsertTop! - beforeInsertTop!)).toBeLessThanOrEqual(2);

      // Delete both inserted files -> P12.md stays at the same screen top.
      const scrollBeforeDelete = await p.evaluate<number>(`window.scrollY`);
      expect((await adminAsk("DELETE", `/api/v1/atoms/${a1}`)).status).toBe(200);
      expect((await adminAsk("DELETE", `/api/v1/atoms/${a2}`)).status).toBe(200);
      await waitFor(
        () => p.evaluate<number>(`window.scrollY`),
        y => y < scrollBeforeDelete - 60,
        5000,
        "window scroll adjusted for 2 deleted rows",
      );
      await nextFrames(p, 2);
      const afterDeleteTop = await rowTop(p, targetId);
      expect(afterDeleteTop).not.toBeNull();
      expect(Math.abs(afterDeleteTop! - beforeInsertTop!)).toBeLessThanOrEqual(2);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${folderId}`);
      await p.close();
    }
  }, 60_000);

  test("pressed row anchor in Explorer: open/close above or below chosen row and slow first open keep pressed row stationary", async () => {
    if (!chrome) return;
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "press-top", type: "atom.folder" } })).body.id as Id;
    const folderA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "FolderA", type: "atom.folder" } })).body.id as Id;
    for (let i = 1; i <= 12; i++) {
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folderA, doc: { name: `A${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: "a\n" } });
    }
    const folderB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "FolderB", type: "atom.folder" } })).body.id as Id;
    let b05 = "" as Id;
    for (let i = 1; i <= 12; i++) {
      const id = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderB, doc: { name: `B${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: "b\n" } })).body.id as Id;
      if (i === 5) b05 = id;
    }
    const folderC = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "FolderC", type: "atom.folder" } })).body.id as Id;
    let c05 = "" as Id;
    for (let i = 1; i <= 24; i++) {
      const id = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderC, doc: { name: `C${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: "c\n" } })).body.id as Id;
      if (i === 5) c05 = id;
    }
    const folderD = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "FolderD", type: "atom.folder" } })).body.id as Id;
    for (let i = 1; i <= 16; i++) {
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folderD, doc: { name: `D${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: "d\n" } });
    }

    const p = await openChrome(chrome);
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__origFetch = window.fetch.bind(window);
          window.__holdFolderD = false;
          window.__releaseFolderD = null;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__holdFolderD && url.includes(${JSON.stringify(`/api/v1/atoms/${folderD}/children`)})) {
              await new Promise(resolve => { window.__releaseFolderD = resolve; });
            }
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, ADMIN);
      await goLive(p, `${origin}/atoms/${topId}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('button[aria-label="Explorer"]'))`), Boolean, 5000, "Explorer toggle");
      await p.evaluate(`document.querySelector('button[aria-label="Explorer"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${folderB}"]'))`), Boolean, 5000, "FolderB visible");

      // Expand A, B, C.
      await p.evaluate(`document.querySelector('[data-tree-id="${folderA}"] .tree-twisty').click()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector('.explorer-tree')?.textContent?.includes("A12.md") === true`), Boolean, 5000, "FolderA expanded");
      await p.evaluate(`document.querySelector('[data-tree-id="${folderB}"] .tree-twisty').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${b05}"]'))`), Boolean, 5000, "FolderB expanded");
      await p.evaluate(`(() => {
        const scroller = document.querySelector('.explorer-tree');
        scroller.scrollTop = 360;
        scroller.dispatchEvent(new Event("scroll"));
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${folderC}"]'))`), Boolean, 5000, "FolderC visible");
      await p.evaluate(`document.querySelector('[data-tree-id="${folderC}"] .tree-twisty').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${c05}"]'))`), Boolean, 5000, "FolderC expanded");

      // 1a. Choose B05, scroll down so FolderB sits mid-viewport, close FolderB -> FolderB stays under pointer.
      await p.evaluate(`(() => {
        const scroller = document.querySelector('.explorer-tree');
        scroller.scrollTop = 240;
        scroller.dispatchEvent(new Event("scroll"));
      })()`);
      await nextFrames(p, 2);
      await p.evaluate(`document.querySelector('[data-tree-id="${b05}"]').click()`);
      await nextFrames(p, 2);
      const bBeforeClose = await rowTop(p, folderB);
      expect(bBeforeClose).not.toBeNull();
      await p.evaluate(`document.querySelector('[data-tree-id="${folderB}"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('[data-tree-id="${b05}"]')`), Boolean, 5000, "FolderB closed");
      await nextFrames(p, 2);
      const bAfterClose = await rowTop(p, folderB);
      expect(bAfterClose).not.toBeNull();
      expect(Math.abs(bAfterClose! - bBeforeClose!)).toBeLessThanOrEqual(2);

      // 1b. Choose C05 in FolderC, open FolderB above it -> FolderB stays under pointer.
      await p.evaluate(`document.querySelector('[data-tree-id="${c05}"]').click()`);
      await nextFrames(p, 2);
      const bBeforeOpen = await rowTop(p, folderB);
      expect(bBeforeOpen).not.toBeNull();
      await p.evaluate(`document.querySelector('[data-tree-id="${folderB}"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${b05}"]'))`), Boolean, 5000, "FolderB reopened");
      await nextFrames(p, 2);
      const bAfterOpen = await rowTop(p, folderB);
      expect(bAfterOpen).not.toBeNull();
      expect(Math.abs(bAfterOpen! - bBeforeOpen!)).toBeLessThanOrEqual(2);

      // 1c. First open of FolderD with held load (loading row -> children arrive): FolderD stays stationary.
      await p.evaluate(`(() => {
        const scroller = document.querySelector('.explorer-tree');
        scroller.scrollTop = scroller.scrollHeight;
        scroller.dispatchEvent(new Event("scroll"));
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${folderD}"]'))`), Boolean, 5000, "FolderD visible");
      await p.evaluate(`window.__holdFolderD = true;`);
      const dBefore = await rowTop(p, folderD);
      expect(dBefore).not.toBeNull();
      await p.evaluate(`document.querySelector('[data-tree-id="${folderD}"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`window.__releaseFolderD !== null`), Boolean, 5000, "FolderD load held");
      await nextFrames(p, 2);
      const dDuringLoad = await rowTop(p, folderD);
      expect(dDuringLoad).not.toBeNull();
      expect(Math.abs(dDuringLoad! - dBefore!)).toBeLessThanOrEqual(2);
      await p.evaluate(`window.__holdFolderD = false; window.__releaseFolderD(); window.__releaseFolderD = null;`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector('.explorer-tree')?.textContent?.includes("D08.md") === true`), Boolean, 5000, "FolderD loaded");
      await nextFrames(p, 2);
      const dAfterLoad = await rowTop(p, folderD);
      expect(dAfterLoad).not.toBeNull();
      expect(Math.abs(dAfterLoad! - dBefore!)).toBeLessThanOrEqual(2);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p.close();
    }
  }, 60_000);

  test("Changed order: moving a visible row to the top never pulls the list, and changing order resets scroll to top", async () => {
    if (!chrome) return;
    const folderId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "changed-order", type: "atom.folder" } })).body.id as Id;
    const files: Array<{ id: Id; name: string }> = [];
    for (let i = 1; i <= 40; i++) {
      const name = `M${String(i).padStart(2, "0")}.md`;
      const id = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name, type: "atom.file.markdown", text: `${name}\n` } })).body.id as Id;
      files.push({ id, name });
    }

    const p = await openChrome(chrome);
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, ADMIN);
      await goLive(p, `${origin}/atoms/${folderId}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('button[aria-label="List"]'))`), Boolean, 5000, "List toggle");
      await p.evaluate(`document.querySelector('button[aria-label="List"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-list-grid [data-live-id="${files[0]!.id}"]'))`), Boolean, 5000, "List rendered");

      // Switch to Changed order (newest first).
      await p.evaluate(`[...document.querySelectorAll('.list-col-btn')].find(b => b.textContent?.startsWith("Changed")).click()`);
      await waitFor(() => p.evaluate<boolean>(`[...document.querySelectorAll('.list-col-btn')].some(b => b.textContent?.includes("Changed ↓"))`), Boolean, 5000, "Changed desc active");

      // Scroll down past top in List and pick the top visible row (movedId) and its neighbour (keepId).
      await p.evaluate(`(() => {
        const scroller = document.querySelector('.atoms-list-grid');
        scroller.scrollTop = 600;
        scroller.dispatchEvent(new Event("scroll"));
      })()`);
      await nextFrames(p, 3);
      const picked = await p.evaluate<{ movedId: string; keepId: string; keepTop: number; scrollBefore: number }>(`(() => {
        const scroller = document.querySelector('.atoms-list-grid');
        const headerBottom = document.querySelector('.atoms-list-header')?.getBoundingClientRect().bottom ?? scroller.getBoundingClientRect().top;
        const rows = [...document.querySelectorAll('.atoms-list-grid [data-live-id]')].filter(r => r.getBoundingClientRect().top >= headerBottom - 2);
        return { movedId: rows[0].dataset.liveId, keepId: rows[1].dataset.liveId, keepTop: rows[1].getBoundingClientRect().top, scrollBefore: scroller.scrollTop };
      })()`);
      expect(picked.scrollBefore).toBeGreaterThan(400);

      // Focus movedId first (proving even a focused moving row is excluded by LIS), then update it so it jumps to index 0 (aria-rowindex 2).
      await p.evaluate(`document.querySelector('.atoms-list-grid [data-live-id="${picked.movedId}"]').click()`);
      await nextFrames(p, 2);
      await Bun.sleep(1100); // timer-wait: advance past timestamp resolution so updated row moves to index 0
      const curMoved = (await adminAsk("GET", `/api/v1/atoms/${picked.movedId}`)).body;
      expect(
        (await adminAsk("PATCH", `/api/v1/atoms/${picked.movedId}`, { doc: { name: curMoved.doc.name, type: curMoved.doc.type, text: "updated!\n" }, version: curMoved.version })).status,
      ).toBe(200);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector('.atoms-list-grid [data-live-id="${picked.movedId}"]')?.getAttribute("aria-rowindex") === "2"`),
        Boolean,
        5000,
        "moved row jumped to top",
      );
      await nextFrames(p, 2);
      const afterMove = await p.evaluate<{ scrollTop: number; keepTop: number | null }>(`({
        scrollTop: document.querySelector('.atoms-list-grid').scrollTop,
        keepTop: document.querySelector('.atoms-list-grid [data-live-id="${picked.keepId}"]')?.getBoundingClientRect().top ?? null,
      })`);
      expect(afterMove.scrollTop).toBeGreaterThan(400);
      expect(afterMove.keepTop).not.toBeNull();
      expect(Math.abs(afterMove.keepTop! - picked.keepTop)).toBeLessThanOrEqual(2);

      // Changing order resets scroll to top while keeping the chosen row and leaving focus on the pressed heading.
      await p.evaluate(`document.querySelector('.atoms-list-grid [data-live-id="${picked.keepId}"]').click()`);
      await nextFrames(p, 2);
      await p.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.list-col-btn')].find(b => b.textContent?.startsWith("Name"));
        btn.focus();
        btn.click();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`[...document.querySelectorAll('.list-col-btn')].some(b => b.textContent?.includes("Name ↑"))`), Boolean, 5000, "Name asc active");
      await nextFrames(p, 3);
      expect(await p.evaluate<number>(`document.querySelector('.atoms-list-grid').scrollTop`)).toBe(0);
      expect(await p.evaluate<string>(`document.activeElement?.textContent ?? ""`)).toContain("Name");

      // Phone (windowScroll) under Changed order: moving a row strictly below the top bar never pulls window to 0.
      await resize(p, 390, 844, true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.phone-vlist [data-live-id]'))`), Boolean, 5000, "Phone list rendered");
      await p.evaluate(`(() => {
        document.querySelector('button[aria-label="More"]').click();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Last changed")))`), Boolean, 5000, "Phone More order row");
      await p.evaluate(`[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Last changed")).click()`);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.sheet')`), Boolean, 5000, "Phone order sheet closed");
      await nextFrames(p, 2);
      await p.evaluate(`window.scrollTo({ top: 900, behavior: "instant" }); window.dispatchEvent(new Event("scroll"));`);
      await nextFrames(p, 3);
      const phonePicked = await p.evaluate<{ movedId: string; keepId: string; keepTop: number; yBefore: number }>(`(() => {
        const barBottom = document.querySelector('.top-bar')?.getBoundingClientRect().bottom ?? 0;
        const rows = [...document.querySelectorAll('.phone-vlist [data-live-id]')].filter(r => r.getBoundingClientRect().top >= barBottom);
        return { movedId: rows[0].dataset.liveId, keepId: rows[1].dataset.liveId, keepTop: rows[1].getBoundingClientRect().top, yBefore: window.scrollY };
      })()`);
      expect(phonePicked.yBefore).toBeGreaterThan(600);

      await Bun.sleep(1100); // timer-wait: advance past timestamp resolution so updated row moves to index 0
      const curPhoneMoved = (await adminAsk("GET", `/api/v1/atoms/${phonePicked.movedId}`)).body;
      expect(
        (await adminAsk("PATCH", `/api/v1/atoms/${phonePicked.movedId}`, { doc: { name: curPhoneMoved.doc.name, type: curPhoneMoved.doc.type, text: "phone updated!\n" }, version: curPhoneMoved.version })).status,
      ).toBe(200);
      await waitFor(() => p.evaluate<boolean>(`(() => {
        const el = document.querySelector('.phone-vlist [data-live-id="${phonePicked.movedId}"]');
        if (!el) return true;
        const barBottom = document.querySelector('.top-bar')?.getBoundingClientRect().bottom ?? 0;
        return el.getBoundingClientRect().top < barBottom;
      })()`), Boolean, 5000, "phone moved row jumped to top");
      await nextFrames(p, 2);
      const phoneAfter = await p.evaluate<{ y: number; keepTop: number | null }>(`({
        y: window.scrollY,
        keepTop: document.querySelector('.phone-vlist [data-live-id="${phonePicked.keepId}"]')?.getBoundingClientRect().top ?? null,
      })`);
      expect(phoneAfter.y).toBeGreaterThan(600);
      expect(phoneAfter.keepTop).not.toBeNull();
      expect(Math.abs(phoneAfter.keepTop! - phonePicked.keepTop)).toBeLessThanOrEqual(2);

      // Phone changing order resets window scroll to 0.
      await p.evaluate(`document.querySelector('button[aria-label="More"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Order by Name")))`), Boolean, 5000, "Phone Order by Name");
      await p.evaluate(`[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Order by Name")).click()`);
      await waitFor(() => p.evaluate<number>(`window.scrollY`), y => y === 0, 5000, "Phone order change reset window scroll to 0");
      expect(await p.evaluate<number>(`window.scrollY`)).toBe(0);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${folderId}`);
      await p.close();
    }
  }, 60_000);

  test("order reset in Columns (last column only) and Tiles", async () => {
    if (!chrome) return;
    const parentId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "col-order-parent", type: "atom.folder" } })).body.id as Id;
    for (let start = 1; start <= 105; start += 15) {
      await Promise.all(
        Array.from({ length: Math.min(15, 106 - start) }, (_, j) => {
          const idx = start + j;
          return adminAsk("POST", "/api/v1/atoms", { parent_id: parentId, doc: { name: `P${String(idx).padStart(3, "0")}.md`, type: "atom.file.markdown", text: "p\n" } });
        }),
      );
    }
    const childId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: parentId, doc: { name: "ZChild", type: "atom.folder" } })).body.id as Id;
    for (let i = 1; i <= 40; i++) {
      await adminAsk("POST", "/api/v1/atoms", { parent_id: childId, doc: { name: `Z${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: "z\n" } });
    }

    const p = await openChrome(chrome);
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, ADMIN);
      await goLive(p, `${origin}/atoms/${childId}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('button[aria-label="Columns"]'))`), Boolean, 5000, "Columns toggle");
      await p.evaluate(`document.querySelector('button[aria-label="Columns"]').click()`);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelectorAll('.columns .column').length >= 3`),
        Boolean,
        5000,
        "Columns showing parent and child",
      );
      await nextFrames(p, 3);
      await p.evaluate(`(() => {
        const cols = document.querySelectorAll('.columns .column');
        const parentCol = cols[cols.length - 2];
        const childCol = cols[cols.length - 1];
        parentCol.scrollTop = 400;
        parentCol.dispatchEvent(new Event("scroll"));
        childCol.scrollTop = 600;
        childCol.dispatchEvent(new Event("scroll"));
      })()`);
      await nextFrames(p, 2);
      const beforeCols = await p.evaluate<{ parentTop: number; childTop: number }>(`(() => {
        const cols = document.querySelectorAll('.columns .column');
        return { parentTop: cols[cols.length - 2].scrollTop, childTop: cols[cols.length - 1].scrollTop };
      })()`);
      expect(beforeCols.parentTop).toBeGreaterThan(200);
      expect(beforeCols.childTop).toBeGreaterThan(400);

      // Change order via More menu -> last column resets to 0, parent column keeps its scroll position.
      await p.evaluate(`document.querySelector('button[aria-label="More"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet button, .sheet .row')].find(r => r.textContent?.includes("Last changed")))`), Boolean, 5000, "Columns Last changed option");
      await p.evaluate(`[...document.querySelectorAll('.sheet button, .sheet .row')].find(r => r.textContent?.includes("Last changed")).click()`);
      await waitFor(
        () => p.evaluate<boolean>(`(() => {
          const cols = document.querySelectorAll('.columns .column');
          const parentCol = cols[cols.length - 2];
          return (
            cols[cols.length - 1]?.scrollTop === 0 &&
            cols[cols.length - 1]?.querySelector('.col-vlist') !== null &&
            (parentCol?.textContent?.includes("P105.md") ?? false)
          );
        })()`),
        Boolean,
        5000,
        "last column reset to 0 and parent column loaded page 2 after order change",
      );
      const afterCols = await p.evaluate<{ childTop: number; zInView: boolean; parentHasP105: boolean }>(`(() => {
        const cols = document.querySelectorAll('.columns .column');
        const pCol = cols[cols.length - 2];
        const pRect = pCol.getBoundingClientRect();
        const zRow = pCol.querySelector('[data-col-id="${childId}"]');
        const zRect = zRow?.getBoundingClientRect() ?? null;
        return {
          childTop: cols[cols.length - 1].scrollTop,
          zInView: zRect !== null && zRect.top >= pRect.top - 1 && zRect.bottom <= pRect.bottom + 1,
          parentHasP105: pCol.textContent?.includes("P105.md") ?? false,
        };
      })()`);
      expect(afterCols.childTop).toBe(0);
      expect(afterCols.zInView).toBe(true);
      expect(afterCols.parentHasP105).toBe(true);

      // Tiles: scroll down and change order -> pane resets to 0.
      await p.evaluate(`document.querySelector('button[aria-label="Tiles"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-tiles-pane [data-tile-id]'))`), Boolean, 5000, "Tiles rendered");
      await p.evaluate(`(() => {
        const pane = document.querySelector('.atoms-tiles-pane');
        pane.scrollTop = 500;
        pane.dispatchEvent(new Event("scroll"));
      })()`);
      await nextFrames(p, 2);
      expect(await p.evaluate<number>(`document.querySelector('.atoms-tiles-pane').scrollTop`)).toBeGreaterThan(200);
      await p.evaluate(`document.querySelector('button[aria-label="More"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet button, .sheet .row')].find(r => r.textContent?.includes("Order by Name")))`), Boolean, 5000, "Tiles Order by Name option");
      await p.evaluate(`[...document.querySelectorAll('.sheet button, .sheet .row')].find(r => r.textContent?.includes("Order by Name")).click()`);
      await waitFor(() => p.evaluate<number>(`document.querySelector('.atoms-tiles-pane')?.scrollTop ?? -1`), t => t === 0, 5000, "Tiles reset to 0 on order change");
      expect(await p.evaluate<number>(`document.querySelector('.atoms-tiles-pane').scrollTop`)).toBe(0);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${parentId}`);
      await p.close();
    }
  }, 60_000);
});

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

      // Delete the anchored row itself (F15.md) while inserting A00.md above -> neighbour F16.md stays put.
      const f16Before = await rowTop(p, nextId);
      expect(f16Before).not.toBeNull();
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folderId, doc: { name: "A00.md", type: "atom.file.markdown", text: "a0\n" } });
      expect((await adminAsk("DELETE", `/api/v1/atoms/${targetId}`)).status).toBe(200);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('[data-live-id="${targetId}"]')`), Boolean, 5000, "F15 removed");
      await nextFrames(p, 2);
      const f16After = await rowTop(p, nextId);
      expect(f16After).not.toBeNull();
      expect(Math.abs(f16After! - f16Before!)).toBeLessThanOrEqual(2);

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
});

// Headless Chrome tests for Links in the Inspector (d6, GR4, GR5, GR6).
// Covers zero post-draw shift below "More", slow connections (1.5 s and 4 s with quiet
// "Loading links…" hint after 1 s and zero aborts/presses), single silent 429 Retry-After retry
// (and double-429 "Try again" recovery), immediate first open + 350 ms switch debounce across
// rapid arrow-key moves, standard Row sizing (17 px phone matching Info) + trailing chevron,
// 5-row sections, "Show all" / "Show fewer" with focus transfer, deduplication, trigger labels,
// duplicate-name parent disambiguation, strictly 2-step ?beyond=true Related, empty omission,
// zero counts, cross-folder navigation + Back, catching_up status line, and optional screenshots.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  showPasswordSignIn,
  type Page,
} from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "Inspector links Chrome test: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-inspector-links-password-123" };
const SHOTS_DIR = process.env.SAVE_LINKS_PICS_DIR ?? join(process.cwd(), "..", "shell-pictures", "links");

let atom: Started;
let page: Page | null = null;
let origin = "";
let adaId: Id;
let adaDir: Id;
let adaCookie = "";
let adaGuard = "";

let mainFolder: Id;
let folderA: Id;
let folderB: Id;
let listFolder: Id;

const ids = {
  hub: "" as Id,
  isolated: "" as Id,
  outTargets: [] as Id[],
  crossFolderTarget: "" as Id,
  backlinkNotes: [] as Id[],
  dupA: "" as Id,
  dupB: "" as Id,
  bridge: "" as Id,
  related2Hop: [] as Id[],
  listNotes: [] as Id[],
};

async function apiReq(
  method: string,
  path: string,
  opts: { body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      Cookie: adaCookie,
      "X-Atom-Guard": adaGuard,
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

async function createFolder(parent: Id, name: string): Promise<Id> {
  const res = await apiReq("POST", "/api/v1/atoms", {
    body: { parent_id: parent, doc: { name, type: "atom.folder" } },
  });
  expect(res.status).toBe(201);
  return String(res.data.id) as Id;
}

async function createNote(parent: Id, name: string, text: string): Promise<Id> {
  const res = await apiReq("POST", "/api/v1/atoms", {
    body: { parent_id: parent, doc: { name, type: "atom.file.markdown", text } },
  });
  expect(res.status).toBe(201);
  return String(res.data.id) as Id;
}

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
}

async function setScheme(p: Page, scheme: "light" | "dark"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: scheme }],
  });
  await nextFrames(p, 2);
}

async function saveShot(p: Page, filename: string): Promise<void> {
  if (process.env.SAVE_LINKS_PICS !== "1") return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  const shot = await p.send("Page.captureScreenshot", { format: "png" });
  const data = String((shot as { data?: string }).data ?? "");
  writeFileSync(join(SHOTS_DIR, filename), Buffer.from(data, "base64"));
}

async function ensureInfoOpen(p: Page): Promise<void> {
  const open = await p.evaluate<boolean>(`document.querySelector(".inspector .fields.info") !== null`);
  if (!open) {
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector .fields.info") !== null`)).toBe(true);
  }
}

async function installFetchPatch(p: Page): Promise<void> {
  await p.evaluate(`(() => {
    if (!window.__origLinksFetch) window.__origLinksFetch = window.fetch.bind(window);
    window.__linksMode = { kind: "live", reqs: [], done: 0 };
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      // Ignore the Markdown reader frame's own lookup and SupersededStrip's limit=1 fetch so this spy counts Inspector Info's 4 slots only.
      if (/[?&]kind=link(?:&|$)/.test(url)) return window.__origLinksFetch(input, init);
      if (/[?&]kind=supersedes&limit=1(?:&|$)/.test(url)) return window.__origLinksFetch(input, init);
      const m = url.match(/\\/api\\/v1\\/atoms\\/([^/]+)\\/(links|backlinks|related)(?:\\?.*)?$/);
      if (m) {
        const op = m[2] === "backlinks" && /[?&]kind=supersedes(?:&|$)/.test(url) ? "replacedBy" : m[2];
        const mode = window.__linksMode;
        mode.reqs.push({ id: decodeURIComponent(m[1]), op, url, at: performance.now() });
        try {
          if (mode.kind === "delay") {
            const ms = mode.delays?.[op] ?? mode.delays?.[m[2]] ?? 0;
            if (ms > 0) {
              await new Promise((resolve, reject) => {
                const end = performance.now() + ms;
                let t = 0;
                const tick = () => {
                  if (performance.now() >= end) resolve();
                  else t = setTimeout(tick, 20);
                };
                tick();
                init?.signal?.addEventListener("abort", () => {
                  clearTimeout(t);
                  reject(new DOMException("Aborted", "AbortError"));
                }, { once: true });
              });
            }
          } else if (mode.kind === "status-count") {
            mode.counts = mode.counts ?? {};
            mode.counts[op] = (mode.counts[op] ?? 0) + 1;
            if (mode.counts[op] <= (mode.failFirst ?? 1)) {
              return new Response(JSON.stringify({ error: "search.too_many", wait: 0 }), {
                status: mode.status ?? 429,
                headers: { "content-type": "application/json", "Retry-After": mode.retryAfter ?? "0" },
              });
            }
          } else if (mode.kind === "hold") {
            await new Promise((resolve, reject) => {
              const check = () => {
                if (mode.release === true) resolve();
                else setTimeout(check, 20);
              };
              check();
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            });
          } else if (mode.kind === "status-op") {
            if (op === mode.op) {
              return new Response(JSON.stringify({ error: "permission.denied" }), {
                status: mode.status ?? 403,
                headers: { "content-type": "application/json" },
              });
            }
          } else if (mode.kind === "status") {
            return new Response(JSON.stringify({ error: "search.too_many", wait: 0 }), {
              status: mode.status ?? 429,
              headers: { "content-type": "application/json", "Retry-After": mode.retryAfter ?? "0" },
            });
          } else if (mode.kind === "catching-up-empty") {
            const key = m[2] === "links" ? "links" : m[2] === "backlinks" ? "backlinks" : "related";
            return new Response(JSON.stringify({ [key]: [], more: false, catching_up: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          } else if (mode.kind === "custom-fixture") {
            const body = mode.responses?.[op] ?? (op === "replacedBy" ? { backlinks: [], more: false } : undefined);
            if (body !== undefined) {
              return new Response(JSON.stringify(body), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
          }
          return await window.__origLinksFetch(input, init);
        } finally {
          mode.done = (mode.done ?? 0) + 1;
        }
      }
      return window.__origLinksFetch(input, init);
    };
  })()`);
}

async function resetFetchMode(p: Page): Promise<void> {
  await p.evaluate(`window.__linksMode = { kind: "live", reqs: [], done: 0 }`);
}

async function readSectionNames(p: Page, heading: string): Promise<Array<{ name: string; detail: string }>> {
  return p.evaluate(`(() => {
    const sections = [...document.querySelectorAll(".inspector-links section")];
    const sec = sections.find(s => s.querySelector(".section-heading")?.textContent?.trim() === ${JSON.stringify(heading)});
    if (!sec) return [];
    return [...sec.querySelectorAll("button.row")].map(el => ({
      name: el.querySelector(".row-title")?.textContent?.trim() ?? "",
      detail: el.querySelector(".row-detail")?.textContent?.trim() ?? "",
    }));
  })()`);
}

async function readHeadings(p: Page): Promise<string[]> {
  return p.evaluate(`[...document.querySelectorAll(".inspector-links .section-heading")].map(el => el.textContent.trim())`);
}

async function measureControlsTop(p: Page): Promise<{ more: number | null; info: number | null; open: number | null }> {
  return p.evaluate(`(() => {
    const more = [...document.querySelectorAll(".inspector-more-part button")].find(b => b.textContent?.trim() === "More");
    const info = [...document.querySelectorAll(".inspector .section-heading")].find(h => h.textContent?.trim() === "Info");
    const open = document.querySelector('.inspector-open button[data-live-id="inspector:open"]');
    return {
      more: more ? more.getBoundingClientRect().top : null,
      info: info ? info.getBoundingClientRect().top : null,
      open: open ? open.getBoundingClientRect().top : null,
    };
  })()`);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  origin = `http://localhost:${atom.port}`;
  const su = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADA.name, password: ADA.password }),
  });
  expect(su.status).toBe(201);
  adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const suBody = (await su.json()) as { user: { id: Id }; guard: string };
  adaId = suBody.user.id;
  adaGuard = suBody.guard;
  adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

  expect((await apiReq("PUT", "/api/v1/me/prefs", { body: { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } } })).status).toBe(200);

  mainFolder = await createFolder(adaDir, "Project");
  folderA = await createFolder(adaDir, "Folder A");
  folderB = await createFolder(adaDir, "Folder B");
  listFolder = await createFolder(adaDir, "Rapid");

  ids.crossFolderTarget = await createNote(folderA, "Cross Guide.md", "# Cross Guide\n\nTarget in Folder A.");
  for (let i = 1; i <= 6; i++) {
    ids.outTargets.push(await createNote(mainFolder, `Target ${i}.md`, `# Target ${i}\n\nPlain target.`));
  }

  const hop2Links: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const hop2Id = await createNote(folderB, `Second Hop ${i}.md`, `# Second Hop ${i}\n\nTwo steps away.`);
    ids.related2Hop.push(hop2Id);
    hop2Links.push(`[[Second Hop ${i}]]`);
  }
  ids.bridge = await createNote(mainFolder, "Bridge.md", `# Bridge\n\n${hop2Links.join("\n")}`);

  const hubLinks = [...ids.outTargets.map((_, i) => `[[Target ${i + 1}]]`), "[[Cross Guide]]", "[[Bridge]]"];
  ids.hub = await createNote(mainFolder, "Hub.md", `# Hub\n\n${hubLinks.join("\n")}`);

  ids.dupA = await createNote(folderA, "Notes.md", "# Notes A\n\nSee [[Hub]].");
  ids.dupB = await createNote(folderB, "Notes.md", "# Notes B\n\nSee [[Hub]].");
  for (let i = 1; i <= 5; i++) {
    ids.backlinkNotes.push(await createNote(mainFolder, `Backlink ${i}.md`, `# Backlink ${i}\n\nReferences [[Hub]].`));
  }

  ids.isolated = await createNote(mainFolder, "Alone.md", "# Alone\n\nNo links here.");

  for (let i = 1; i <= 12; i++) {
    const pad = String(i).padStart(2, "0");
    ids.listNotes.push(await createNote(listFolder, `Step ${pad}.md`, `# Step ${pad}\n\nList item.`));
  }

  await atom.linkSweeper.drain();

  page = await openChrome(chrome, { finePointer: true });
  await resize(page, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);
  await page.go(`${origin}/`);
  expect(await page.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
  await showPasswordSignIn(page);
  await setInput(page, '.sign-in input[name="name"]', ADA.name);
  await setInput(page, '.sign-in input[name="password"]', ADA.password);
  expect(await clickWhen(page, `document.querySelector('.sign-in button[type="submit"]')`)).toBe(true);
  expect(await page.until(`document.querySelector(".home-title") !== null`)).toBe(true);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("d6: Links in Inspector Info", () => {
  test("zero post-draw shift when answers arrive out of order, and on error", async () => {
    const p = page!;
    await setScheme(p, "light");
    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "delay", reqs: [], delays: { related: 120, backlinks: 180, links: 320 } }`);

    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector(".inspector-more-part button") !== null && document.querySelector(".inspector .fields.info")?.textContent?.includes("Size") && document.querySelector(".inspector .fields.info")?.textContent?.includes("Permissions")`)).toBe(true);
    await nextFrames(p, 3);
    const before = await measureControlsTop(p);
    expect(before.more).not.toBeNull();
    expect(before.info).not.toBeNull();

    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    await nextFrames(p, 2);
    const after = await measureControlsTop(p);
    expect(after.more).toBe(before.more);
    expect(after.info).toBe(before.info);
    expect(after.open).toBe(before.open);

    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "status", status: 429, retryAfter: "0", reqs: [] }`);
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector(".inspector-more-part button") !== null && document.querySelector(".inspector .fields.info")?.textContent?.includes("Size") && document.querySelector(".inspector .fields.info")?.textContent?.includes("Permissions")`)).toBe(true);
    await nextFrames(p, 3);
    const beforeErr = await measureControlsTop(p);
    expect(await p.until(`document.querySelector(".inspector-links .links-status-row") !== null`, 5000)).toBe(true);
    await nextFrames(p, 2);
    const afterErr = await measureControlsTop(p);
    expect(afterErr.more).toBe(beforeErr.more);
    expect(afterErr.info).toBe(beforeErr.info);
    expect(afterErr.open).toBe(beforeErr.open);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector .banner.failure") === null`)).toBe(true);
    await resetFetchMode(p);
  }, 60_000);

  test("slow answers (1.5 s and 4 s) show quiet Loading links… after 1 s and appear with zero press", async () => {
    const p = page!;
    await setScheme(p, "light");
    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "delay", reqs: [], delays: { links: 1500, backlinks: 1500, related: 1500 } }`);
    await ensureInfoOpen(p);

    // Nothing shown during the first second.
    // timer-wait: confirm loading hint does not appear during the first second
    await Bun.sleep(250);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links") === null`)).toBe(true);

    // Quiet "Loading links…" appears after 1 s.
    expect(await p.until(`document.querySelector('.inspector-links [role="status"]')?.textContent?.trim() === "Loading links…"`, 2000)).toBe(true);
    await saveShot(p, "desktop-light-loading.png");

    // All 3 sections replace it automatically at ~1.5 s without any click.
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 3000)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status") === null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row") === null`)).toBe(true);

    // Now test one very slow endpoint (4 s) alongside two fast ones: single paint, no abort, no Try again.
    await p.evaluate(`window.__linksMode = { kind: "delay", reqs: [], delays: { links: 0, backlinks: 0, related: 4000 } }`);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector") === null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);

    expect(await p.until(`document.querySelector('.inspector-links [role="status"]')?.textContent?.trim() === "Loading links…"`, 2500)).toBe(true);
    expect(await p.evaluate<number>(`document.querySelectorAll(".inspector-links section").length`)).toBe(0);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row") === null`)).toBe(true);

    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from", "Related"]);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row") === null`)).toBe(true);
    await resetFetchMode(p);
  }, 60_000);

  test("single 429 retries silently once via Retry-After; double 429 shows quiet Try again and recovers", async () => {
    const p = page!;
    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "status-count", status: 429, failFirst: 1, retryAfter: "0", counts: {}, reqs: [] }`);
    await ensureInfoOpen(p);

    // First 429 retries silently once and renders all 3 sections with zero Try again.
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row") === null`)).toBe(true);
    // Each of the 4 Inspector slots retries once (reader frame also hits unfiltered `/links`).
    expect(await p.evaluate<{ replacedBy: number; backlinks: number; related: number; links: number }>(`(() => {
      const c = { replacedBy: 0, backlinks: 0, related: 0, links: 0 };
      for (const r of window.__linksMode.reqs) if (r.op in c) c[r.op]++;
      return c;
    })()`)).toMatchObject({ replacedBy: 2, backlinks: 2, related: 2 });
    expect(await p.evaluate<number>(`window.__linksMode.reqs.filter(r => r.op === "links").length`)).toBeGreaterThanOrEqual(2);

    // Double 429 shows quiet "Could not load links." + "Try again", zero failure banner, then recovers.
    // Every answer stays 429 until the press: the reader frame asks the same `/links` address whenever it is ready,
    // so a count of failures shared with it could let Info's retry through.
    await p.evaluate(`window.__linksMode = { kind: "status", status: 429, retryAfter: "0", reqs: [] }`);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector") === null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector-links .links-status-text")?.textContent?.trim() === "Could not load links."`, 5000)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector .banner.failure") === null`)).toBe(true);
    // One silent retry per slot and no more.
    expect(await p.evaluate<Record<string, number>>(`(() => {
      const c = { replacedBy: 0, backlinks: 0, related: 0 };
      for (const r of window.__linksMode.reqs) if (r.op in c) c[r.op]++;
      return c;
    })()`)).toEqual({ replacedBy: 2, backlinks: 2, related: 2 });
    await resetFetchMode(p);
    expect(await clickWhen(p, `document.querySelector(".inspector-links .links-status-row button")`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
  }, 60_000);

  test("sections show 5 rows, zero counts, Show all/fewer + focus move, parent disambiguation, beyond=true, dedupe, and trigger labels", async () => {
    const p = page!;
    await setScheme(p, "light");
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);
    await p.go(`${origin}/atoms/${ids.hub}`);
    await installFetchPatch(p);
    await resetFetchMode(p);
    const infoOpen = await p.evaluate<boolean>(`document.querySelector(".inspector .fields.info") !== null`);
    if (infoOpen) {
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
      expect(await p.until(`document.querySelector(".inspector") === null`, 5000)).toBe(true);
    }
    await ensureInfoOpen(p);

    expect(await p.until(`window.__linksMode.reqs.some(r => r.op === "related")`, 5000)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from", "Related"]);

    const relUrl = await p.evaluate<string | null>(`window.__linksMode.reqs.find(r => r.op === "related")?.url ?? null`);
    expect(relUrl).toContain("beyond=true");

    expect((await readSectionNames(p, "Links to")).length).toBe(5);
    expect((await readSectionNames(p, "Linked from")).length).toBe(5);
    expect((await readSectionNames(p, "Related")).length).toBe(5);
    const chromeTexts = await p.evaluate<string[]>(`[
      ...[...document.querySelectorAll(".inspector-links .section-heading")].map(e => e.textContent.trim()),
      ...[...document.querySelectorAll(".inspector-links .links-more button")].map(e => e.textContent.trim()),
    ]`);
    expect(chromeTexts).toEqual(["Links to", "Linked from", "Related", "Show all", "Show all", "Show all"]);

    // Every row shows a trailing chevron affordance.
    const allHaveChevron = await p.evaluate<boolean>(`[...document.querySelectorAll(".inspector-links button.row")].every(r => r.querySelector("svg.chevron") !== null)`);
    expect(allHaveChevron).toBe(true);

    // Save desktop light & dark screenshots.
    await saveShot(p, "desktop-light-many.png");
    await setScheme(p, "dark");
    await saveShot(p, "desktop-dark-many.png");
    await setScheme(p, "light");

    // Expand "Linked from": reveals all 7, moves focus to row 6 (index 5), disambiguates Notes.md.
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelectorAll("button.row").length === 7;
    })()`, 5000)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return [...(sec?.querySelectorAll("button.row") ?? [])].indexOf(document.activeElement) === 5;
    })()`, 2000)).toBe(true);
    const back7 = await readSectionNames(p, "Linked from");
    const dupRows = back7.filter(r => r.name === "Notes.md");
    expect(dupRows.length).toBe(2);
    expect(dupRows.some(r => r.detail.includes("Folder A"))).toBe(true);
    expect(dupRows.some(r => r.detail.includes("Folder B"))).toBe(true);

    // Capture scrolled desktop view showing disambiguated Notes.md + Related.
    await p.evaluate(`(() => {
      const pane = document.querySelector(".atoms-info-pane");
      if (pane) pane.scrollTop = pane.scrollHeight;
    })()`);
    await nextFrames(p, 2);
    await saveShot(p, "desktop-light-many-scrolled.png");

    // Collapse "Linked from" back to 5.
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelectorAll("button.row").length === 5;
    })()`)).toBe(true);

    // Expand "Related": 6 strictly 2-step items with Via Bridge.md.
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Related");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Related");
      return sec?.querySelectorAll("button.row").length === 6;
    })()`, 5000)).toBe(true);
    const rel6 = await readSectionNames(p, "Related");
    expect(rel6.every(r => r.name.startsWith("Second Hop "))).toBe(true);
    expect(rel6.every(r => r.detail.includes("Via Bridge.md"))).toBe(true);

    // Dedupe (link > ref > trigger) and trigger labels ("Triggers", "Triggered by").
    await p.evaluate(`window.__linksMode = {
      kind: "custom-fixture",
      reqs: [],
      responses: {
        links: {
          links: [
            { key: "dup", id: "id-dup", name: "Dup.md", path: ["id-dup"], kind: "ref" },
            { key: "dup", id: "id-dup", name: "Dup.md", path: ["id-dup"], kind: "link" },
            { key: "", id: "id-trig-out", name: "Work Folder", path: ["id-trig-out"], kind: "trigger" },
          ],
          more: false,
        },
        backlinks: {
          backlinks: [
            { id: "id-trig-in", name: "on-save", path: ["id-trig-in"], names: ["on-save"], kind: "trigger", updated_at: new Date().toISOString() },
          ],
          more: false,
        },
        related: { related: [], more: false },
      },
    }`);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector") === null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 2`, 5000)).toBe(true);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from"]);
    expect(await readSectionNames(p, "Links to")).toEqual([
      { name: "Dup.md", detail: "" },
      { name: "Work Folder", detail: "Triggers" },
    ]);
    expect((await readSectionNames(p, "Linked from"))[0]!.detail).toContain("Triggered by");
    await resetFetchMode(p);
  }, 60_000);

  test("isolated note omits panel; catching_up shows quiet status; cross-folder click & Back work", async () => {
    const p = page!;
    await setScheme(p, "light");
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);

    await p.go(`${origin}/atoms/${ids.isolated}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
    await installFetchPatch(p);
    await resetFetchMode(p);
    await ensureInfoOpen(p);
    expect(await p.until(`window.__linksMode.done === 4`, 5000)).toBe(true);
    await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links") === null`)).toBe(true);
    await saveShot(p, "desktop-light-none.png");

    await p.evaluate(`window.__linksMode = { kind: "catching-up-empty", reqs: [], done: 0 }`);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector") === null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector-links .links-status")?.textContent?.trim() === "Still catching up on older links."`, 5000)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector .banner.failure") === null`)).toBe(true);
    await saveShot(p, "desktop-light-catching-up.png");

    await p.go(`${origin}/atoms/${ids.hub}`);
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Links to");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Links to");
      return [...(sec?.querySelectorAll("button.row") ?? [])].some(r => r.textContent?.includes("Cross Guide.md"));
    })()`, 5000)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll(".inspector-links button.row")].find(r => r.textContent?.includes("Cross Guide.md")) ?? null`)).toBe(true);
    expect(await p.until(`location.pathname === "/atoms/${ids.crossFolderTarget}"`, 5000)).toBe(true);
    await p.evaluate(`history.back()`);
    expect(await p.until(`location.pathname === "/atoms/${ids.hub}"`, 5000)).toBe(true);
  }, 60_000);

  test("live refresh keeps sections and row focus while held, ignores 503 failure, and empties on 403", async () => {
    const p = page!;
    await setScheme(p, "light");
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);
    await p.go(`${origin}/atoms/${ids.hub}`);
    await ensureInfoOpen(p);
    await installFetchPatch(p);
    await resetFetchMode(p);

    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);

    // Focus the first row of "Linked from".
    const focusedTitle = await p.evaluate<string | null>(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      const row = sec?.querySelector("button.row");
      if (!row) return null;
      row.focus();
      return row.querySelector(".row-title")?.textContent?.trim() ?? null;
    })()`);
    expect(focusedTitle).not.toBeNull();

    // Helper: save Hub.md via API so live notice triggers a refresh on the open note.
    const saveHub = async (suffix: string) => {
      const got = await apiReq("GET", `/api/v1/atoms/${ids.hub}`);
      expect(got.status).toBe(200);
      const rev = Number(got.data.revision);
      const doc = got.data.doc as Record<string, unknown>;
      const text = String(doc.text ?? "").replace(/\n\nUpdated:.*$/, "") + `\n\nUpdated: ${suffix}`;
      const res = await fetch(`${origin}/api/v1/atoms/${ids.hub}`, {
        method: "PATCH",
        headers: {
          Cookie: adaCookie,
          "X-Atom-Guard": adaGuard,
          "Content-Type": "application/json",
          "If-Match": `"${rev}"`,
        },
        body: JSON.stringify({ doc: { name: doc.name, type: doc.type, text } }),
      });
      expect(res.status).toBe(200);
    };

    // 1. Hold all refresh answers while saving the note: rows and focus stay throughout.
    await p.evaluate(`window.__linksMode = { kind: "hold", release: false, reqs: [], done: 0 }`);
    await saveHub("held-1");
    expect(await p.until(`new Set(window.__linksMode.reqs.map(r => r.op)).size === 4`, 5000)).toBe(true);
    // timer-wait: confirm held refresh does not clear sections or drop row focus
    await Bun.sleep(150);
    const duringHold = await p.evaluate<{ headings: number; stillFocused: boolean; title: string | null }>(`(() => {
      const el = document.activeElement;
      return {
        headings: document.querySelectorAll(".inspector-links section").length,
        stillFocused: el?.tagName === "BUTTON" && el.classList.contains("row"),
        title: el?.querySelector(".row-title")?.textContent?.trim() ?? null,
      };
    })()`);
    expect(duringHold).toEqual({ headings: 3, stillFocused: true, title: focusedTitle });

    // Release and confirm everything stays intact with focus preserved.
    await p.evaluate(`window.__linksMode.release = true`);
    expect(await p.until(`window.__linksMode.done === window.__linksMode.reqs.length && new Set(window.__linksMode.reqs.map(r => r.op)).size === 4`, 5000)).toBe(true);
    await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const afterRelease = await p.evaluate<{ headings: number; stillFocused: boolean; title: string | null }>(`(() => {
      const el = document.activeElement;
      return {
        headings: document.querySelectorAll(".inspector-links section").length,
        stillFocused: el?.tagName === "BUTTON" && el.classList.contains("row"),
        title: el?.querySelector(".row-title")?.textContent?.trim() ?? null,
      };
    })()`);
    expect(afterRelease).toEqual({ headings: 3, stillFocused: true, title: focusedTitle });

    // 2. Refresh returns 503: last good rows stay and NO error / Try again line appears.
    await p.evaluate(`window.__linksMode = { kind: "status", status: 503, reqs: [], done: 0 }`);
    await saveHub("err-503");
    expect(await p.until(`new Set(window.__linksMode.reqs.map(r => r.op)).size === 4`, 5000)).toBe(true);
    expect(await p.until(`window.__linksMode.done === window.__linksMode.reqs.length`, 5000)).toBe(true);
    // timer-wait: confirm failed 503 refresh does not show error or clear rows
    await Bun.sleep(100);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from", "Related"]);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row") === null`)).toBe(true);

    // 3. Refresh returns 403 for backlinks: calm answer empties "Linked from" cleanly.
    await p.evaluate(`window.__linksMode = { kind: "status-op", op: "backlinks", status: 403, reqs: [], done: 0 }`);
    await saveHub("perm-403");
    expect(await p.until(`new Set(window.__linksMode.reqs.map(r => r.op)).size === 4`, 5000)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 2`, 5000)).toBe(true);
    expect(await readHeadings(p)).toEqual(["Links to", "Related"]);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row") === null`)).toBe(true);
    await resetFetchMode(p);
  }, 60_000);

  test("first open fetches immediately, rapid arrow-key moves debounce 350 ms without 429", async () => {
    const p = page!;
    await setScheme(p, "light");
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);
    expect((await apiReq("PUT", "/api/v1/me/prefs", { body: { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } } })).status).toBe(200);
    await p.go(`${origin}/atoms/${listFolder}`);
    expect(await p.until(`document.querySelectorAll(".atoms-list-row").length === 12`, 5000)).toBe(true);
    await installFetchPatch(p);
    await resetFetchMode(p);

    expect(await clickWhen(p, `document.querySelector('.atoms-list-row')`)).toBe(true);
    const openedAt = await p.evaluate<number>(`performance.now()`);
    await ensureInfoOpen(p);
    expect(await p.until(`window.__linksMode.reqs.length === 4 && window.__linksMode.done === 4`, 5000)).toBe(true);
    const firstReqAt = await p.evaluate<number>(`window.__linksMode.reqs[0].at`);
    expect(firstReqAt - openedAt).toBeLessThan(350);

    await p.evaluate(`window.__linksMode.reqs = []; window.__linksMode.done = 0;`);
    await p.evaluate(`document.querySelector(".atoms-list-row")?.focus()`);
    const maxGapMs = await p.evaluate<number>(`(async () => {
      let maxGap = 0;
      let last = performance.now();
      for (let i = 0; i < 10; i++) {
        const target = document.activeElement ?? document.querySelector(".atoms-list-row");
        target?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true }));
        await new Promise(resolve => setTimeout(resolve, 25));
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
      }
      return maxGap;
    })()`);
    expect(maxGapMs).toBeLessThan(350);

    expect(await p.evaluate<number>(`window.__linksMode.reqs.length`)).toBe(0);
    expect(await p.until(`window.__linksMode.reqs.length === 4 && window.__linksMode.done === 4`, 2000)).toBe(true);
    const uniqueIds = await p.evaluate<string[]>(`[...new Set(window.__linksMode.reqs.map(r => r.id))]`);
    expect(uniqueIds).toEqual([ids.listNotes[10]!]);

    // Remounting for another note 120 ms after closing Info (> 50 ms, < 350 ms) must still debounce.
    await p.evaluate(`window.__linksMode.reqs = []; window.__linksMode.done = 0;`);
    expect(await clickWhen(p, `document.querySelector('.atoms-list-row')`)).toBe(true);
    expect(await p.until(`window.__linksMode.reqs.length === 4 && window.__linksMode.done === 4`, 5000)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector") === null`, 5000)).toBe(true);
    // timer-wait: confirm remounting past the 50 ms guard does not bypass the 350 ms switch debounce
    await Bun.sleep(120);
    await p.evaluate(`window.__linksMode.reqs = []; window.__linksMode.done = 0;`);
    expect(await clickWhen(p, `document.querySelectorAll('.atoms-list-row')[1]`)).toBe(true);
    await ensureInfoOpen(p);
    expect(await p.evaluate<number>(`window.__linksMode.reqs.length`)).toBe(0);
    expect(await p.until(`window.__linksMode.reqs.length === 4 && window.__linksMode.done === 4`, 2000)).toBe(true);
    const slowUniqueIds = await p.evaluate<string[]>(`[...new Set(window.__linksMode.reqs.map(r => r.id))]`);
    expect(slowUniqueIds).toEqual([ids.listNotes[1]!]);

    expect((await apiReq("PUT", "/api/v1/me/prefs", { body: { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } } })).status).toBe(200);
  }, 60_000);

  test("phone stacked Info matches 17 px value font size, shows chevrons, and captures top + scrolled shots", async () => {
    const p = page!;
    await resize(p, { width: 390, height: 844, mobile: true }, `document.documentElement.clientWidth === 390`);
    await setScheme(p, "light");
    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info Hub.md"]') !== null || document.querySelector('button[aria-label="Info"]') !== null`, 5000)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info Hub.md"]') ?? document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);

    // Phone row titles must match the Info value font size (17 px) and show a trailing chevron.
    const phoneCheck = await p.evaluate<{ infoSize: string; rowSize: string; allChevron: boolean }>(`(() => {
      const infoVal = document.querySelector(".inspector .fields.info dd");
      const rowTitle = document.querySelector(".inspector-links .row-title");
      const rows = [...document.querySelectorAll(".inspector-links button.row")];
      return {
        infoSize: infoVal ? getComputedStyle(infoVal).fontSize : "",
        rowSize: rowTitle ? getComputedStyle(rowTitle).fontSize : "",
        allChevron: rows.length > 0 && rows.every(r => r.querySelector("svg.chevron") !== null),
      };
    })()`);
    expect(phoneCheck.rowSize).toBe(phoneCheck.infoSize);
    expect(phoneCheck.rowSize).toBe("17px");
    expect(phoneCheck.allChevron).toBe(true);

    await saveShot(p, "phone-light-many.png");
    await setScheme(p, "dark");
    await saveShot(p, "phone-dark-many.png");
    await setScheme(p, "light");

    // Scroll down on phone to capture "Linked from" and "Related".
    await p.evaluate(`(() => {
      const pane = document.querySelector('[data-pane^="phone:info:"]') ?? document.scrollingElement;
      if (pane) pane.scrollTop = pane.scrollHeight;
    })()`);
    await nextFrames(p, 2);
    await saveShot(p, "phone-light-many-scrolled.png");
  }, 60_000);
});

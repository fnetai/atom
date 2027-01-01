// Headless Chrome tests for Links in the Inspector (d6, GR4, GR5, GR6).
// Covers zero post-draw shift below "More", 1 s slow-endpoint partial paint + "Try again",
// immediate first open + 350 ms switch debounce across rapid arrow-key moves, 5-row sections,
// "Show all" / "Show fewer" with focus transfer, deduplication, trigger labels, duplicate-name
// parent disambiguation, strictly 2-step ?beyond=true Related, empty omission, zero counts,
// cross-folder navigation + Back, catching_up status line, 429 recovery, and optional screenshots.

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
    window.__linksMode = { kind: "live", reqs: [] };
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const m = url.match(/\\/api\\/v1\\/atoms\\/([^/]+)\\/(links|backlinks|related)(?:\\?.*)?$/);
      if (m) {
        window.__linksMode.reqs.push({ id: decodeURIComponent(m[1]), op: m[2], url, at: performance.now() });
        const mode = window.__linksMode;
        if (mode.kind === "delay") {
          const ms = mode.delays?.[m[2]] ?? 0;
          if (ms > 0) {
            await new Promise((resolve, reject) => {
              const t = setTimeout(resolve, ms);
              init?.signal?.addEventListener("abort", () => {
                clearTimeout(t);
                reject(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            });
          }
        } else if (mode.kind === "hold-related") {
          if (m[2] === "related" && mode.releaseRelated !== true) {
            await new Promise((resolve, reject) => {
              const check = () => {
                if (mode.releaseRelated) resolve();
                else setTimeout(check, 25);
              };
              check();
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            });
          }
        } else if (mode.kind === "status") {
          return new Response(JSON.stringify({ error: "search.too_many", message: "Too many" }), {
            status: mode.status ?? 429,
            headers: { "content-type": "application/json" },
          });
        } else if (mode.kind === "catching-up-empty") {
          const key = m[2] === "links" ? "links" : m[2] === "backlinks" ? "backlinks" : "related";
          return new Response(JSON.stringify({ [key]: [], more: false, catching_up: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        } else if (mode.kind === "catching-up-live") {
          const res = await window.__origLinksFetch(input, init);
          const json = await res.json();
          return new Response(JSON.stringify({ ...json, catching_up: true }), {
            status: res.status,
            headers: { "content-type": "application/json" },
          });
        } else if (mode.kind === "custom-fixture") {
          const body = mode.responses?.[m[2]];
          if (body !== undefined) {
            return new Response(JSON.stringify(body), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
        }
      }
      return window.__origLinksFetch(input, init);
    };
  })()`);
}

async function resetFetchMode(p: Page): Promise<void> {
  await p.evaluate(`window.__linksMode = { kind: "live", reqs: [] }`);
}

async function readSectionNames(p: Page, heading: string): Promise<Array<{ name: string; detail: string }>> {
  return p.evaluate(`(() => {
    const sections = [...document.querySelectorAll(".inspector-links section")];
    const sec = sections.find(s => s.querySelector(".section-heading")?.textContent?.trim() === ${JSON.stringify(heading)});
    if (!sec) return [];
    return [...sec.querySelectorAll(".links-row")].map(el => ({
      name: el.querySelector(".links-row-name")?.textContent?.trim() ?? "",
      detail: el.querySelector(".links-row-detail")?.textContent?.trim() ?? "",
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

  // Prefer explorer view so Info sits side-by-side cleanly on desktop.
  expect((await apiReq("PUT", "/api/v1/me/prefs", { body: { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } } })).status).toBe(200);

  mainFolder = await createFolder(adaDir, "Project");
  folderA = await createFolder(adaDir, "Folder A");
  folderB = await createFolder(adaDir, "Folder B");
  listFolder = await createFolder(adaDir, "Rapid");

  // Cross-folder target and 6 additional outgoing targets (7 total outgoing).
  ids.crossFolderTarget = await createNote(folderA, "Cross Guide.md", "# Cross Guide\n\nTarget in Folder A.");
  for (let i = 1; i <= 6; i++) {
    ids.outTargets.push(await createNote(mainFolder, `Target ${i}.md`, `# Target ${i}\n\nPlain target.`));
  }

  // Bridge note that links to 6 2-step related notes (and does NOT directly link to Hub except via Hub -> Bridge).
  const hop2Links: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const hop2Id = await createNote(folderB, `Second Hop ${i}.md`, `# Second Hop ${i}\n\nTwo steps away.`);
    ids.related2Hop.push(hop2Id);
    hop2Links.push(`[[Second Hop ${i}]]`);
  }
  ids.bridge = await createNote(mainFolder, "Bridge.md", `# Bridge\n\n${hop2Links.join("\n")}`);

  // Hub links to 6 Target notes + Cross Guide (plus Bridge so Bridge creates 6 2-step related notes).
  const hubLinks = [
    ...ids.outTargets.map((_, i) => `[[Target ${i + 1}]]`),
    "[[Cross Guide]]",
    "[[Bridge]]",
  ];
  ids.hub = await createNote(mainFolder, "Hub.md", `# Hub\n\n${hubLinks.join("\n")}`);

  // 7 backlinks pointing to Hub, including two Notes.md in different folders for parent disambiguation.
  ids.dupA = await createNote(folderA, "Notes.md", "# Notes A\n\nSee [[Hub]].");
  ids.dupB = await createNote(folderB, "Notes.md", "# Notes B\n\nSee [[Hub]].");
  for (let i = 1; i <= 5; i++) {
    ids.backlinkNotes.push(await createNote(mainFolder, `Backlink ${i}.md`, `# Backlink ${i}\n\nReferences [[Hub]].`));
  }

  // Isolated note with zero outgoing/incoming/related edges.
  ids.isolated = await createNote(mainFolder, "Alone.md", "# Alone\n\nNo links here.");

  // 12 notes in Rapid folder for rapid arrow-key debounce testing.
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
    // Delay /links longest so /related and /backlinks resolve first.
    await p.evaluate(`window.__linksMode = { kind: "delay", reqs: [], delays: { related: 120, backlinks: 180, links: 320 } }`);

    await ensureInfoOpen(p);
    // Wait until fullAtom hydration and Info rows settle before measuring the links-only shift.
    expect(await p.until(`document.querySelector(".inspector-more-part button") !== null && document.querySelector(".inspector .fields.info")?.textContent?.includes("Size") && document.querySelector(".inspector .fields.info")?.textContent?.includes("Permissions")`)).toBe(true);
    await nextFrames(p, 3);
    const before = await measureControlsTop(p);
    expect(before.more).not.toBeNull();
    expect(before.info).not.toBeNull();

    // Wait for all 3 links sections to render together in one commit.
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    await nextFrames(p, 2);
    const after = await measureControlsTop(p);
    expect(after.more).toBe(before.more);
    expect(after.info).toBe(before.info);
    expect(after.open).toBe(before.open);

    // Also verify zero shift when all 3 fail with 429.
    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "status", status: 429, reqs: [] }`);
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

  test("1 s slow-endpoint cutoff paints settled sections with Try again, then fills in when released", async () => {
    const p = page!;
    await p.go(`${origin}/atoms/${ids.hub}`);
    await ensureInfoOpen(p);
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "hold-related", releaseRelated: false, reqs: [] }`);

    // Close and reopen Info so InspectorLinks mounts fresh and fetches immediately.
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector") === null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);

    // Must NOT paint immediately while /related is held within the first 1 s.
    await Bun.sleep(250);
    expect(await p.evaluate<number>(`document.querySelectorAll(".inspector-links section").length`)).toBe(0);

    // After ~1.1 s, Links to and Linked from draw with the quiet Try again row.
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 2`, 3000)).toBe(true);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from"]);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row button")?.textContent?.trim() === "Try again"`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector .banner.failure") === null`)).toBe(true);

    // Release /related: because the 1 s timeout aborted it, zero unrequested shift/insert occurs
    // until the user explicitly presses "Try again".
    await p.evaluate(`window.__linksMode.releaseRelated = true`);
    await Bun.sleep(150);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from"]);
    expect(await clickWhen(p, `document.querySelector(".inspector-links .links-status-row button")`)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 3000)).toBe(true);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from", "Related"]);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links .links-status-row") === null`)).toBe(true);
    await resetFetchMode(p);
  }, 60_000);

  test("sections show 5 rows, zero counts, Show all/fewer + focus move, parent disambiguation, beyond=true, dedupe, and trigger labels", async () => {
    const p = page!;
    await setScheme(p, "light");
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);
    await p.go(`${origin}/atoms/${ids.hub}`);
    await ensureInfoOpen(p);
    await installFetchPatch(p);
    await resetFetchMode(p);

    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    expect(await readHeadings(p)).toEqual(["Links to", "Linked from", "Related"]);

    // Verify /related always sent beyond=true.
    const relUrl = await p.evaluate<string | null>(`window.__linksMode.reqs.find(r => r.op === "related")?.url ?? null`);
    expect(relUrl).toContain("beyond=true");

    // 5 rows per section initially, zero numeric counts in headings/buttons.
    const links5 = await readSectionNames(p, "Links to");
    const back5 = await readSectionNames(p, "Linked from");
    const rel5 = await readSectionNames(p, "Related");
    expect(links5.length).toBe(5);
    expect(back5.length).toBe(5);
    expect(rel5.length).toBe(5);
    const chromeTexts = await p.evaluate<string[]>(`[
      ...[...document.querySelectorAll(".inspector-links .section-heading")].map(e => e.textContent.trim()),
      ...[...document.querySelectorAll(".inspector-links .links-more button")].map(e => e.textContent.trim()),
    ]`);
    expect(chromeTexts).toEqual(["Links to", "Linked from", "Related", "Show all", "Show all", "Show all"]);

    // Expand "Linked from": reveals all 7, moves focus to 6th row (index 5), disambiguates Notes.md by parent folder.
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelectorAll(".links-row").length === 7;
    })()`, 5000)).toBe(true);
    const focusMoved = await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return [...(sec?.querySelectorAll(".links-row") ?? [])].indexOf(document.activeElement) === 5;
    })()`, 2000);
    expect(focusMoved).toBe(true);
    const back7 = await readSectionNames(p, "Linked from");
    const dupRows = back7.filter(r => r.name === "Notes.md");
    expect(dupRows.length).toBe(2);
    expect(dupRows.some(r => r.detail.includes("Folder A"))).toBe(true);
    expect(dupRows.some(r => r.detail.includes("Folder B"))).toBe(true);

    // Save desktop light & dark screenshots with expanded backlinks.
    await saveShot(p, "desktop-light-many.png");
    await setScheme(p, "dark");
    await saveShot(p, "desktop-dark-many.png");
    await setScheme(p, "light");

    // Collapse "Linked from" back to 5.
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelectorAll(".links-row").length === 5;
    })()`)).toBe(true);

    // Expand "Related": 6 strictly 2-step items with Via Bridge.md and zero overlap with Links to / Linked from.
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Related");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Related");
      return sec?.querySelectorAll(".links-row").length === 6;
    })()`, 5000)).toBe(true);
    const rel6 = await readSectionNames(p, "Related");
    expect(rel6.every(r => r.name.startsWith("Second Hop "))).toBe(true);
    expect(rel6.every(r => r.detail.includes("Via Bridge.md"))).toBe(true);

    // Capture scrolled desktop view showing "Linked from" (disambiguated Notes.md) and "Related" (Via Bridge.md).
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Linked from");
      return sec?.querySelectorAll(".links-row").length === 7;
    })()`, 5000)).toBe(true);
    await p.evaluate(`(() => {
      const pane = document.querySelector(".atoms-info-pane");
      if (pane) pane.scrollTop = pane.scrollHeight;
    })()`);
    await nextFrames(p, 2);
    await saveShot(p, "desktop-light-many-scrolled.png");

    // Check deduplication (link > ref > trigger) and trigger labels ("Triggers", "Triggered by").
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
    const fixtureLinks = await readSectionNames(p, "Links to");
    expect(fixtureLinks).toEqual([
      { name: "Dup.md", detail: "" },
      { name: "Work Folder", detail: "Triggers" },
    ]);
    const fixtureBack = await readSectionNames(p, "Linked from");
    expect(fixtureBack.length).toBe(1);
    expect(fixtureBack[0]!.detail).toContain("Triggered by");
    await resetFetchMode(p);
  }, 60_000);

  test("isolated note omits panel; catching_up shows quiet status; 429 Try again recovers; cross-folder click & Back work", async () => {
    const p = page!;
    await setScheme(p, "light");
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.documentElement.clientWidth === 1280`);

    // Isolated note: .inspector-links absent (null).
    await p.go(`${origin}/atoms/${ids.isolated}`);
    await ensureInfoOpen(p);
    await Bun.sleep(500);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector-links") === null`)).toBe(true);
    await saveShot(p, "desktop-light-none.png");

    // catching_up with zero links: quiet role=status line shown, no failure banner.
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "catching-up-empty", reqs: [] }`);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector") === null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector-links .links-status")?.textContent?.trim() === "Still catching up on older links."`, 5000)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector .banner.failure") === null`)).toBe(true);
    await saveShot(p, "desktop-light-catching-up.png");

    // 429 failure -> quiet "Could not load links." + "Try again" -> recovers cleanly.
    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info"]') !== null`)).toBe(true);
    await installFetchPatch(p);
    await p.evaluate(`window.__linksMode = { kind: "status", status: 429, reqs: [] }`);
    await ensureInfoOpen(p);
    expect(await p.until(`document.querySelector(".inspector-links .links-status-text")?.textContent?.trim() === "Could not load links."`, 5000)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector(".inspector .banner.failure") === null`)).toBe(true);
    await resetFetchMode(p);
    expect(await clickWhen(p, `document.querySelector(".inspector-links .links-status-row button")`)).toBe(true);
    const recovered = await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000);
    if (!recovered) {
      const diag = await p.evaluate(`({ html: document.querySelector(".inspector-links")?.innerHTML ?? null, reqs: window.__linksMode.reqs })`);
      console.error("TEST4_RETRY_DIAG:", JSON.stringify(diag));
    }
    expect(recovered).toBe(true);

    // Cross-folder click navigates via go() to Cross Guide.md and Back returns to Hub.md.
    expect(await clickWhen(p, `(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Links to");
      return sec?.querySelector(".links-more button") ?? null;
    })()`)).toBe(true);
    expect(await p.until(`(() => {
      const sec = [...document.querySelectorAll(".inspector-links section")].find(s => s.querySelector(".section-heading")?.textContent?.trim() === "Links to");
      return [...(sec?.querySelectorAll(".links-row") ?? [])].some(r => r.textContent?.includes("Cross Guide.md"));
    })()`, 5000)).toBe(true);
    expect(await clickWhen(p, `(() => {
      return [...document.querySelectorAll(".inspector-links .links-row")].find(r => r.textContent?.includes("Cross Guide.md")) ?? null;
    })()`)).toBe(true);
    expect(await p.until(`location.pathname === "/atoms/${ids.crossFolderTarget}"`, 5000)).toBe(true);
    await p.evaluate(`history.back()`);
    expect(await p.until(`location.pathname === "/atoms/${ids.hub}"`, 5000)).toBe(true);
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

    // Select first note and open Info — should fetch immediately (well under 350 ms).
    expect(await clickWhen(p, `document.querySelector('.atoms-list-row')`)).toBe(true);
    const openedAt = await p.evaluate<number>(`performance.now()`);
    await ensureInfoOpen(p);
    expect(await p.until(`window.__linksMode.reqs.length >= 1`, 1000)).toBe(true);
    const firstReqAt = await p.evaluate<number>(`window.__linksMode.reqs[0].at`);
    expect(firstReqAt - openedAt).toBeLessThan(350);

    // Clear log and dispatch 10 rapid ArrowDown moves (50 ms apart).
    await p.evaluate(`window.__linksMode.reqs = []`);
    await p.evaluate(`document.querySelector(".atoms-list-row")?.focus()`);
    for (let i = 0; i < 10; i++) {
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await Bun.sleep(50);
    }

    // While moving rapidly, intermediate notes should NOT have fired requests.
    const duringCount = await p.evaluate<number>(`window.__linksMode.reqs.length`);
    expect(duringCount).toBe(0);

    // Wait past 350 ms debounce: only the final settled note fires its 3 requests.
    expect(await p.until(`window.__linksMode.reqs.length === 3`, 2000)).toBe(true);
    const uniqueIds = await p.evaluate<string[]>(`[...new Set(window.__linksMode.reqs.map(r => r.id))]`);
    expect(uniqueIds.length).toBe(1);
    expect(uniqueIds[0]).toBe(ids.listNotes[10]);

    // Restore explorer view preference.
    expect((await apiReq("PUT", "/api/v1/me/prefs", { body: { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } } })).status).toBe(200);
  }, 60_000);

  test("phone stacked Info light & dark screenshots", async () => {
    const p = page!;
    await resize(p, { width: 390, height: 844, mobile: true }, `document.documentElement.clientWidth === 390`);
    await setScheme(p, "light");
    await p.go(`${origin}/atoms/${ids.hub}`);
    expect(await p.until(`document.querySelector('button[aria-label="Info Hub.md"]') !== null || document.querySelector('button[aria-label="Info"]') !== null`, 5000)).toBe(true);
    expect(await clickWhen(p, `document.querySelector('button[aria-label="Info Hub.md"]') ?? document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await p.until(`document.querySelector(".inspector .fields.info") !== null`, 5000)).toBe(true);
    expect(await p.until(`document.querySelectorAll(".inspector-links section").length === 3`, 5000)).toBe(true);
    await saveShot(p, "phone-light-many.png");
    await setScheme(p, "dark");
    await saveShot(p, "phone-dark-many.png");
  }, 60_000);
});

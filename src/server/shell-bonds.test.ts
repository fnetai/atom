// Real-Chrome E2E tests for GR9 (`quote`) and GR10 (`supersedes`) bonds against the live server:
// 5-section Info order, `Replaced by` fetched separately (never hidden when the newer note also
// links or quotes the old one), Read-mode newer-note strip (no `.md`, silent on failure, iframe
// `scrollTop` compensation when held), wrapped `[[...]]` / `[[...|alias]]` `supersedes` head links
// in Info and reader iframe, `superseded` detail across Search/Query/Tagged, and 3-size light/dark shots.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  nextFrames,
  openChrome,
  pressFindKey,
  pressMouse,
  requireChromeInCi,
  resize,
  showPasswordSignIn,
  typeInPage,
  type Page,
} from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
requireChromeInCi(chrome, "Bonds UI Chrome test: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "ada@atom.test", password: "ada-bonds-ui-password-123" };
const ADMIN = { name: "admin@atom.test", password: "admin-bonds-ui-password-123" };
const PICS_DIR = process.env.BONDS_PICS_DIR ?? join(process.cwd(), "..", "shell-pictures", "bonds");

let atom: Started | undefined;
let origin = "";
let adaDir: Id;
let adaCookie = "";
let adaGuard = "";
let folderId: Id;
let oldNoteId: Id;
let newerWikiId: Id;
let newerQuoteId: Id;
let replacedPriorId: Id;
let bothLinkQuoteId: Id;
let quoteOnlyId: Id;
let incomingQuoteId: Id;
let relatedNoteId: Id;

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown>; cookie?: string }> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      origin,
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.guard ? { "X-Atom-Guard": opts.guard } : {}),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const cookie = res.headers.getSetCookie().filter(s => !/^(__Host-)?avioos-known/.test(s))[0]?.split(";")[0];
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data, cookie };
}

async function setScheme(p: Page, scheme: "light" | "dark"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: scheme }],
  });
  await nextFrames(p, 2);
}

async function saveShot(p: Page, filename: string): Promise<void> {
  if (process.env.SAVE_BONDS_PICS !== "1") return;
  mkdirSync(PICS_DIR, { recursive: true });
  const shot = await p.send("Page.captureScreenshot", { format: "png" });
  const data = String((shot as { data?: string }).data ?? "");
  writeFileSync(join(PICS_DIR, filename), Buffer.from(data, "base64"));
}

async function signInAs(p: Page, name: string, password: string): Promise<void> {
  await p.go(`${origin}/`);
  await showPasswordSignIn(p);
  expect(await p.until(`document.querySelector('input[name="name"]') !== null`)).toBe(true);
  await pressMouse(p, `document.querySelector('input[name="name"]')`);
  await typeInPage(p, name, { selector: 'input[name="name"]' });
  await pressMouse(p, `document.querySelector('input[name="password"]')`);
  await typeInPage(p, password, { selector: 'input[name="password"]' });
  await pressMouse(p, `document.querySelector('button[type="submit"]')`);
  expect(await p.until(`document.querySelector(".shell") !== null`)).toBe(true);
}

async function withFrameSession<T>(
  p: Page,
  fn: (sessionId: string) => Promise<T>,
  touch = false,
): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(
    `document.querySelector(".frame-host iframe[data-frame-state='shown']")?.src ?? null`,
  );
  if (!shownSrc) throw new Error("No visible app iframe");
  const { targetInfos } = (await p.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  };
  const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
  if (!iframeTarget) throw new Error("No OOPIF target for reader iframe");
  const { sessionId } = (await p.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as {
    sessionId: string;
  };
  try {
    if (touch) {
      await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
    }
    return await fn(sessionId);
  } finally {
    await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

async function frameEval<T>(p: Page, expr: string): Promise<T> {
  return await withFrameSession(p, async sessionId => {
    const res = (await p.send(
      "Runtime.evaluate",
      { expression: expr, returnByValue: true, awaitPromise: true },
      sessionId,
    )) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    return res.result!.value;
  });
}

async function waitFrame(p: Page, expr: string, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const ok = await frameEval<boolean>(p, expr);
      if (ok) return;
    } catch {
      // frame still loading
    }
    await nextFrames(p, 2);
  }
  throw new Error(`Timed out waiting inside frame for: ${expr}`);
}

async function framePointOf(p: Page, selector: string): Promise<{ x: number; y: number }> {
  const frameRect = await p.evaluate<{ left: number; top: number }>(`(() => {
    const el = document.querySelector(".frame-host iframe[data-frame-state='shown']");
    if (!el) throw new Error("No visible app iframe");
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top };
  })()`);
  const innerRect = await frameEval<{ left: number; top: number; width: number; height: number }>(
    p,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error("Missing element in frame: " + ${JSON.stringify(selector)});
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
  );
  await nextFrames(p, 2);
  return {
    x: frameRect.left + innerRect.left + innerRect.width / 2,
    y: frameRect.top + innerRect.top + innerRect.height / 2,
  };
}

async function openInfoIfClosed(p: Page): Promise<void> {
  const hasLinks = await p.evaluate<boolean>(`document.querySelector('.inspector-links') !== null`);
  if (hasLinks) return;
  const pressed = await clickWhen(
    p,
    `[...document.querySelectorAll('button')].find(b => {
      const label = b.getAttribute("aria-label") ?? "";
      return label === "Info" || label.startsWith("Info ") || b.textContent?.trim() === "Info";
    })`,
  );
  expect(pressed).toBe(true);
}

/** Tiny fetch interceptor strictly for deterministic 503 failure & held-strip scroll tests. */
function buildStripTestScript(oldId: string): string {
  return `(() => {
    if (window.__bondsStripHooked) return;
    window.__bondsStripHooked = true;
    const oldId = ${JSON.stringify(oldId)};
    const orig = window.fetch.bind(window);
    window.__bondsStripHeld = 0;
    const waiters = [];
    window.__bondsReleaseStrip = () => {
      sessionStorage.removeItem("__bondsHoldStrip");
      while (waiters.length > 0) waiters.shift()();
    };
    window.fetch = (input, init) => {
      const url = String(input);
      const isStrip = url.includes("/api/v1/atoms/" + oldId + "/backlinks") && url.includes("kind=supersedes") && url.includes("limit=1");
      if (isStrip && sessionStorage.getItem("__bondsFailStrip") === "1") {
        return Promise.resolve(new Response(JSON.stringify({ error: "network.failed" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }));
      }
      if (isStrip && sessionStorage.getItem("__bondsHoldStrip") === "1") {
        window.__bondsStripHeld++;
        return new Promise(resolve => {
          waiters.push(() => resolve(orig(input, init)));
        });
      }
      return orig(input, init);
    };
  })()`;
}

(chrome ? describe : describe.skip)("GR9 & GR10: bonds in Info, Read-mode strip, Search detail, and head supersedes links (live server)", () => {
  beforeAll(async () => {
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
    origin = `http://localhost:${atom.port}`;
    const users = (await atom.kernel.byUrn("users"))!;

    const setupRes = await apiReq("POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: ADMIN.name, password: ADMIN.password },
    });
    expect(setupRes.status).toBe(201);
    const adminSi = await apiReq("POST", "/api/v1/sign-in/password", {
      body: { name: ADMIN.name, password: ADMIN.password },
    });
    const adminCookie = adminSi.cookie!;
    const adminGuard = String(adminSi.data.guard);

    const adaMade = await apiReq("POST", "/api/v1/atoms", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { parent_id: users.id, doc: { name: ADA.name, type: "atom.user" } },
    });
    const adaId = String(adaMade.data.id) as Id;
    await apiReq("PUT", `/api/v1/users/${adaId}/password`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: { password: ADA.password, current: ADMIN.password },
    });

    const si = await apiReq("POST", "/api/v1/sign-in/password", {
      body: { name: ADA.name, password: ADA.password },
    });
    adaCookie = si.cookie!;
    adaGuard = String(si.data.guard);
    adaDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, adaId))!.id;

    const folderRes = await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: adaDir, doc: { name: "Our house", type: "atom.folder" } },
    });
    folderId = String(folderRes.data.id);

    const makeNote = async (name: string, text: string): Promise<Id> => {
      const res = await apiReq("POST", "/api/v1/atoms", {
        cookie: adaCookie,
        guard: adaGuard,
        body: { parent_id: folderId, doc: { name, type: "atom.file.markdown", text } },
      });
      expect(res.status).toBe(201);
      return String(res.data.id);
    };

    const longBody = Array.from(
      { length: 40 },
      (_, i) => `## Section ${i + 1}\n\nParagraph ${i + 1} covering boiler valves, flow temperature, and heating balance across every room.`,
    ).join("\n\n");

    // Seed target notes first so link/quote/supersedes edges resolve deterministically.
    replacedPriorId = await makeNote("Old heater notes.md", "# Old heater notes\n\nEarlier sizing notes.");
    bothLinkQuoteId = await makeNote("Radiator guide.md", "# Radiator guide\n\nPanel output table.");
    quoteOnlyId = await makeNote("Pipe sizing.md", "# Pipe sizing\n\nFlow velocity chart.");
    relatedNoteId = await makeNote(
      "Pump notes.md",
      `---\ntags:\n  - heating\n  - cellar\n---\n\n# Pump notes\n\nLow-loss header settings.`,
    );

    // `Boiler plan v1.md`:
    // - `supersedes`: wrapped wiki-link `[[Old heater notes]]` (resolved) + `Missing draft` (plain text)
    // - links `[[Radiator guide]]` AND mentions `"Radiator guide"` in prose (link wins over quote)
    // - mentions `"Pipe sizing"` in prose only (`Mentioned by title` in `Links to`)
    // - shares tag `heating` with `Pump notes.md` (surfaces in `Related`)
    oldNoteId = await makeNote(
      "Boiler plan v1.md",
      `---\ndate: 2026-12-01\nsupersedes:\n  - "[[Old heater notes]]"\n  - Missing draft\ntags:\n  - heating\n---\n\n# Boiler plan v1\n\nSee [[Radiator guide]], also check "Radiator guide" and "Pipe sizing" for boiler flow rates.\n\n${longBody}`,
    );

    // Incoming quoted title only -> appears in `Linked from` with `Mentioned by title · <time>`.
    incomingQuoteId = await makeNote(
      "Winter checklist.md",
      `# Winter checklist\n\nDouble-check the settings from "Boiler plan v1" before the cold snap.`,
    );

    // Newer note #1: wrapped `supersedes: "[[Boiler plan v1|old plan]]"` AND body wiki-link `[[Boiler plan v1]]`!
    // Unfiltered `/backlinks` returns it as `kind: "link"` (`link > quote > supersedes`).
    newerWikiId = await makeNote(
      "Boiler plan v2.md",
      `---\nsupersedes: "[[Boiler plan v1|old plan]]"\n---\n\n# Boiler plan v2\n\nUpdated boiler heating plan replacing [[Boiler plan v1]].`,
    );

    // Newer note #2: plain `supersedes: Boiler plan v1` AND quoted title in body!
    // Unfiltered `/backlinks` returns it as `kind: "quote"` (`quote > supersedes`).
    newerQuoteId = await makeNote(
      "Boiler plan v3.md",
      `---\nsupersedes: Boiler plan v1\n---\n\n# Boiler plan v3\n\nLatest boiler revision building on "Boiler plan v1" measurements.`,
    );
  });

  afterAll(async () => {
    await atom?.stop();
  });

  test("live API contract: superseded on search/query/tags, query ranks newer first, /links includes names", async () => {
    expect(replacedPriorId.length).toBeGreaterThan(0);
    expect(bothLinkQuoteId.length).toBeGreaterThan(0);
    expect(quoteOnlyId.length).toBeGreaterThan(0);
    expect(incomingQuoteId.length).toBeGreaterThan(0);
    expect(relatedNoteId.length).toBeGreaterThan(0);
    expect(newerWikiId.length).toBeGreaterThan(0);
    expect(newerQuoteId.length).toBeGreaterThan(0);

    const searchRes = await apiReq("POST", "/api/v1/search", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { q: "boiler", limit: 20 },
    });
    expect(searchRes.status).toBe(200);
    const searchAtoms = searchRes.data.atoms as Array<{ id: string; superseded?: boolean }>;
    expect(searchAtoms.find(a => a.id === oldNoteId)?.superseded).toBe(true);
    expect(searchAtoms.find(a => a.id === newerQuoteId)?.superseded).toBeUndefined();

    const queryRes = await apiReq("POST", "/api/v1/query", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { query: "boiler plan", limit: 10 },
    });
    expect(queryRes.status).toBe(200);
    const passages = queryRes.data.passages as Array<{ id: string; superseded?: boolean }>;
    const idxOld = passages.findIndex(p => p.id === oldNoteId);
    const idxNew = passages.findIndex(p => p.id === newerQuoteId || p.id === newerWikiId);
    expect(idxOld).toBeGreaterThanOrEqual(0);
    expect(idxNew).toBeGreaterThanOrEqual(0);
    expect(idxNew).toBeLessThan(idxOld);
    expect(passages[idxOld]?.superseded).toBe(true);

    const tagsRes = await apiReq("GET", "/api/v1/tags/notes?tag=heating&limit=20", { cookie: adaCookie });
    expect(tagsRes.status).toBe(200);
    const tagNotes = tagsRes.data.notes as Array<{ id: string; superseded?: boolean }>;
    expect(tagNotes.find(n => n.id === oldNoteId)?.superseded).toBe(true);

    const linksRes = await apiReq("GET", `/api/v1/atoms/${oldNoteId}/links`, { cookie: adaCookie });
    expect(linksRes.status).toBe(200);
    const outLinks = linksRes.data.links as Array<{ id: string; kind: string; names?: string[] }>;
    const supRow = outLinks.find(r => r.kind === "supersedes" && r.id === replacedPriorId);
    expect(supRow?.names?.length).toBe(3);
    expect(supRow?.names?.slice(1)).toEqual(["Our house", "Old heater notes.md"]);
  });

  test("desktop: live 5-section Info (both wiki-link & quote superseders kept in Replaced by, omitted from Linked from), wrapped supersedes links, scrolled Info & Search shots, strip fail/hold", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await signInAs(p, ADA.name, ADA.password);
      await p.send("Page.addScriptToEvaluateOnNewDocument", { source: buildStripTestScript(oldNoteId) });
      await resize(p, { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }, "true");

      // Open Boiler plan v1.md (superseded by both v2 with [[wiki-link]] and v3 with quoted title).
      await p.go(`${origin}/atoms/${oldNoteId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-note-link[data-supersedes-key="old heater notes"]') !== null`);
      expect(await p.until(`document.querySelector('.draft-bar')?.textContent?.includes('A newer note takes its place: Boiler plan v3') === true`, 6_000)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('.draft-bar')?.textContent ?? ""`)).not.toContain("Boiler plan v3.md");

      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelectorAll('.inspector-links section').length === 5`, 6_000)).toBe(true);

      // Strip must STAY after Info opens (regression test: unfiltered /backlinks carries v2 as `link` and v3 as `quote`).
      expect(await p.evaluate<boolean>(`document.querySelector('.draft-bar') !== null`)).toBe(true);

      const headings = await p.evaluate<string[]>(`[...document.querySelectorAll('.inspector-links section .section-heading')].map(el => el.textContent?.trim())`);
      expect(headings).toEqual(["Replaced by", "Takes the place of", "Links to", "Linked from", "Related"]);

      // `Replaced by` contains BOTH v2 (wiki-link) and v3 (quote).
      const replacedText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="inspector-replaced-by-${oldNoteId}"]')?.textContent ?? ""`);
      expect(replacedText).toContain("Boiler plan v2.md");
      expect(replacedText).toContain("Boiler plan v3.md");

      // `Takes the place of` shows `Old heater notes.md` with folder `Our house` from server `names`.
      const takesText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="inspector-takes-place-of-${oldNoteId}"]')?.textContent ?? ""`);
      expect(takesText).toContain("Old heater notes.md");
      expect(takesText).toContain("Our house");

      // `Links to` omits `Old heater notes.md`, shows `Radiator guide.md` once (link wins over quote), and shows `Pipe sizing.md` as `Mentioned by title`.
      const linksToText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="inspector-links-to-${oldNoteId}"]')?.textContent ?? ""`);
      expect(linksToText).not.toContain("Old heater notes.md");
      expect(linksToText.match(/Radiator guide\.md/g)?.length ?? 0).toBe(1);
      expect(linksToText).not.toContain("Radiator guide.mdMentioned by title");
      expect(linksToText).toContain("Pipe sizing.md");
      expect(linksToText).toContain("Mentioned by title");

      // `Linked from` omits BOTH v2 and v3 (they live in `Replaced by`), and shows `Winter checklist.md` as `Mentioned by title · <time>`.
      const linkedFromText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="inspector-linked-from-${oldNoteId}"]')?.textContent ?? ""`);
      expect(linkedFromText).not.toContain("Boiler plan v2.md");
      expect(linkedFromText).not.toContain("Boiler plan v3.md");
      expect(linkedFromText).toContain("Winter checklist.md");
      expect(linkedFromText).toContain("Mentioned by title · ");

      // Head `supersedes`: wrapped `[[Old heater notes]]` resolves to plain underlined button (not a chip) in Info & reader iframe; `Missing draft` stays plain text.
      expect(await p.until(`document.querySelectorAll('button.note-link').length === 1`, 2_000)).toBe(true);
      expect(await p.evaluate<string[]>(`[...document.querySelectorAll('button.note-link')].map(b => b.textContent?.trim())`)).toEqual(["Old heater notes"]);
      expect(await p.evaluate<boolean>(`document.querySelector('button.note-link')?.closest('.prop-chip') === null`)).toBe(true);
      expect(await frameEval<string[]>(p, `[...document.querySelectorAll('button.md-prop-note-link')].map(b => b.textContent?.trim())`)).toEqual(["Old heater notes"]);
      expect(await frameEval<boolean>(p, `document.querySelector('button.md-prop-note-link')?.closest('.md-prop-chip') === null`)).toBe(true);

      // Capture desktop read + Info top (light & dark).
      await setScheme(p, "light");
      await saveShot(p, "desktop-light-read-info.png");
      await setScheme(p, "dark");
      await saveShot(p, "desktop-dark-read-info.png");

      // Capture desktop scrolled Info showing `Links to` (`Mentioned by title`), `Linked from`, and `Related`.
      await p.evaluate(`(() => { const pane = document.querySelector(".atoms-info-pane"); if (pane) pane.scrollTop = pane.scrollHeight; })()`);
      await nextFrames(p, 2);
      await setScheme(p, "light");
      await saveShot(p, "desktop-light-info-scrolled.png");
      await setScheme(p, "dark");
      await saveShot(p, "desktop-dark-info-scrolled.png");
      await setScheme(p, "light");

      // Verify wrapped alias form `[[Boiler plan v1|old plan]]` resolves in Info AND reader on Boiler plan v2.md!
      await p.go(`${origin}/atoms/${newerWikiId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-note-link[data-supersedes-key="boiler plan v1"]') !== null`);
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelectorAll('button.note-link').length === 1`, 3_000)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('button.note-link')?.textContent?.trim() ?? ""`)).toBe("old plan");
      expect(await frameEval<string>(p, `document.querySelector('button.md-prop-note-link')?.textContent?.trim() ?? ""`)).toBe("old plan");

      // Navigate via reader iframe button back to Boiler plan v1.md.
      const supPt = await framePointOf(p, `button.md-prop-note-link[data-supersedes-key="boiler plan v1"]`);
      await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: supPt.x, y: supPt.y });
      // mouse-at: a supersedes link button inside the reader iframe
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: supPt.x, y: supPt.y, button: "left", clickCount: 1 });
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: supPt.x, y: supPt.y, button: "left", clickCount: 1 });
      expect(await p.until(`location.pathname === '/atoms/${oldNoteId}'`, 6_000)).toBe(true);

      // Search point 5 on live server: word hits include newer & older with `A newer note takes its place · My Atoms › Our house`.
      await pressFindKey(p);
      expect(await p.until(`document.querySelector('.find-input') !== null`)).toBe(true);
      await typeInPage(p, "boiler", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('.find-results')?.textContent?.includes('A newer note takes its place · My Atoms › Our house') === true`, 6_000)).toBe(true);
      await setScheme(p, "light");
      await saveShot(p, "desktop-light-search-superseded.png");
      await setScheme(p, "dark");
      await saveShot(p, "desktop-dark-search-superseded.png");
      await setScheme(p, "light");

      // Tagged list also carries `A newer note takes its place`.
      await p.evaluate(`(() => { const el = document.querySelector('.find-input'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await typeInPage(p, "#", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('#find-opt-tag\\\\:heating') !== null`)).toBe(true);
      await pressMouse(p, `document.querySelector('#find-opt-tag\\\\:heating')`);
      expect(await p.until(`document.querySelector('.find-results')?.textContent?.includes('A newer note takes its place · My Atoms › Our house · ') === true`, 6_000)).toBe(true);

      // Failed strip read says nothing (no strip, no error banner).
      await p.evaluate(`sessionStorage.setItem("__bondsFailStrip", "1");`);
      await p.go(`${origin}/atoms/${oldNoteId}`);
      await waitFrame(p, `document.querySelector('article.md-preview') !== null`);
      await nextFrames(p, 6);
      expect(await p.evaluate<boolean>(`document.querySelector('.draft-bar') !== null`)).toBe(false);

      // Held strip read compensates scrollTop inside iframe when strip appears after scrolling.
      await p.evaluate(`sessionStorage.removeItem("__bondsFailStrip"); sessionStorage.setItem("__bondsHoldStrip", "1");`);
      await p.go(`${origin}/atoms/${oldNoteId}`);
      await waitFrame(p, `document.querySelector('article.md-preview') !== null`);
      expect(await p.until(`window.__bondsStripHeld === 1`, 6_000)).toBe(true);
      await frameEval(p, `(() => { const el = document.querySelector('.md-preview'); el.scrollTop = 240; return el.scrollTop; })()`);
      const beforeScroll = await frameEval<number>(p, `document.querySelector('.md-preview').scrollTop`);
      expect(beforeScroll).toBe(240);
      await p.evaluate(`window.__bondsReleaseStrip()`);
      expect(await p.until(`document.querySelector('.draft-bar') !== null`, 6_000)).toBe(true);
      await nextFrames(p, 4);
      const afterScroll = await frameEval<number>(p, `document.querySelector('.md-preview').scrollTop`);
      expect(afterScroll).toBeGreaterThan(beforeScroll);
      await p.evaluate(`sessionStorage.removeItem("__bondsHoldStrip");`);

      // Clicking `Open` on Read-mode strip opens Boiler plan v3.md.
      await pressMouse(p, `document.querySelector('.draft-bar button')`);
      expect(await p.until(`location.pathname === '/atoms/${newerQuoteId}'`, 6_000)).toBe(true);

      // Tablet (820x1180) light/dark captures.
      await resize(p, { width: 820, height: 1180, mobile: false, deviceScaleFactor: 1 }, "true");
      await p.go(`${origin}/atoms/${oldNoteId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-note-link[data-supersedes-key="old heater notes"]') !== null`);
      expect(await p.until(`document.querySelector('.draft-bar') !== null`, 6_000)).toBe(true);
      await setScheme(p, "light");
      await saveShot(p, "tablet-light-read-strip.png");
      await setScheme(p, "dark");
      await saveShot(p, "tablet-dark-read-strip.png");
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelectorAll('.inspector-links section').length === 5`, 6_000)).toBe(true);
      await setScheme(p, "light");
      await saveShot(p, "tablet-light-info-bonds.png");
      await setScheme(p, "dark");
      await saveShot(p, "tablet-dark-info-bonds.png");
    } finally {
      await p.close();
    }
  }, 60_000);

  test("phone (390x844, coarse): strip, 44 pt supersedes target, right-column Info, scrolled Info & Search shots", async () => {
    const p = await openChrome(chrome!, { finePointer: false });
    try {
      await signInAs(p, ADA.name, ADA.password);
      await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await resize(p, { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 }, "true");
      await p.go(`${origin}/atoms/${oldNoteId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-note-link[data-supersedes-key="old heater notes"]') !== null`);
      expect(await p.until(`document.querySelector('.draft-bar')?.textContent?.includes('Boiler plan v3') === true`, 6_000)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('.draft-bar')?.textContent ?? ""`)).not.toContain("Boiler plan v3.md");

      await withFrameSession(
        p,
        async sessionId => {
          const res = (await p.send(
            "Runtime.evaluate",
            {
              expression: `(() => {
                const btn = document.querySelector('button.md-prop-note-link');
                btn.scrollIntoView({ block: "center" });
                const r = btn.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
                return {
                  hitAbove: document.elementFromPoint(cx, r.top - 5) === btn,
                  hitBelow: document.elementFromPoint(cx, r.bottom + 5) === btn,
                  overflow,
                };
              })()`,
              returnByValue: true,
              awaitPromise: true,
            },
            sessionId,
          )) as { result?: { value: { hitAbove: boolean; hitBelow: boolean; overflow: boolean } } };
          expect(res.result!.value).toEqual({ hitAbove: true, hitBelow: true, overflow: false });
          await setScheme(p, "light");
          await saveShot(p, "phone-light-read-strip.png");
          await setScheme(p, "dark");
          await saveShot(p, "phone-dark-read-strip.png");
        },
        true,
      );

      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelectorAll('.inspector-links section').length === 5`, 6_000)).toBe(true);
      expect(await p.until(`document.querySelectorAll('button.note-link').length === 1`, 2_000)).toBe(true);
      const phoneSupSameRow = await p.evaluate<boolean>(`(() => {
        const btn = document.querySelector('button.note-link');
        const row = btn?.closest('.field-row');
        const dt = row?.querySelector('dt');
        const dd = row?.querySelector('dd');
        if (!dt || !dd) return false;
        return !row.classList.contains('under') && dd.offsetTop <= dt.offsetTop + 1;
      })()`);
      expect(phoneSupSameRow).toBe(true);
      expect(await p.evaluate<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)).toBe(false);

      await setScheme(p, "light");
      await saveShot(p, "phone-light-info-bonds.png");
      await setScheme(p, "dark");
      await saveShot(p, "phone-dark-info-bonds.png");

      // Capture phone scrolled Info showing `Links to` (`Mentioned by title`), `Linked from`, and `Related`.
      await p.evaluate(`(() => {
        const pane = document.querySelector('[data-pane^="phone:info:"]') ?? document.scrollingElement;
        if (pane) pane.scrollTop = pane.scrollHeight;
      })()`);
      await nextFrames(p, 2);
      await setScheme(p, "light");
      await saveShot(p, "phone-light-info-scrolled.png");
      await setScheme(p, "dark");
      await saveShot(p, "phone-dark-info-scrolled.png");

      // Phone Search point 5 capture.
      await pressFindKey(p);
      expect(await p.until(`document.querySelector('.find-input') !== null`)).toBe(true);
      await typeInPage(p, "boiler", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('.find-results')?.textContent?.includes('A newer note takes its place · My Atoms › Our house') === true`, 6_000)).toBe(true);
      await setScheme(p, "light");
      await saveShot(p, "phone-light-search-superseded.png");
      await setScheme(p, "dark");
      await saveShot(p, "phone-dark-search-superseded.png");
    } finally {
      await p.close();
    }
  }, 60_000);

  test("bare unquoted YAML supersedes creates bond, strip, Replaced by, and clean resolved/unresolved head display", async () => {
    const createNote = async (name: string, text: string): Promise<Id> => {
      const res = await apiReq("POST", "/api/v1/atoms", {
        cookie: adaCookie,
        guard: adaGuard,
        body: { parent_id: folderId, doc: { name, type: "atom.file.markdown", text } },
      });
      expect(res.status).toBe(201);
      return String(res.data.id);
    };

    const bareOldId = await createNote("Bare target plan.md", "# Bare target plan\n\nOriginal bare target.");
    const bareNewAliasId = await createNote(
      "Bare replacer alias.md",
      `---\nsupersedes: [[Bare target plan|bare alias]]\n---\n\n# Bare replacer alias\n\nUses bare unquoted alias syntax.`,
    );
    const bareMixedId = await createNote(
      "Bare replacer mixed.md",
      `---\nsupersedes:\n  - [[Bare target plan]]\n  - [[Missing bare target]]\n  - Plain bare note\n---\n\n# Bare replacer mixed\n\nMixed bare list.`,
    );
    const bareYearTargetId = await createNote("2026.md", "# 2026\n\nAnnual plan.");
    await createNote("7.md", "# 7\n\nPlain seven.");
    const bareYearReplacerId = await createNote(
      "Year replacer.md",
      `---\nsupersedes: [[2026]]\n---\n\n# Year replacer\n\nReplaces bare integer year.`,
    );
    const bareYearMissingId = await createNote(
      "Year missing.md",
      `---\nsupersedes: [[2027]]\n---\n\n# Year missing\n\nUnresolved bare integer year.`,
    );
    const bareLeadingZeroId = await createNote(
      "Leading zero.md",
      `---\nsupersedes: [[007]]\n---\n\n# Leading zero\n\nMust not match 7.`,
    );

    const linksRes = await apiReq("GET", `/api/v1/atoms/${bareNewAliasId}/links?kind=supersedes`, { cookie: adaCookie });
    expect(linksRes.status).toBe(200);
    expect((linksRes.data.links as Array<{ id: string }>).map(l => l.id)).toContain(bareOldId);

    const mixedLinks = await apiReq("GET", `/api/v1/atoms/${bareMixedId}/links?kind=supersedes`, { cookie: adaCookie });
    expect(mixedLinks.status).toBe(200);
    expect((mixedLinks.data.links as Array<{ id: string }>).map(l => l.id)).toContain(bareOldId);

    const yearLinks = await apiReq("GET", `/api/v1/atoms/${bareYearReplacerId}/links?kind=supersedes`, { cookie: adaCookie });
    expect(yearLinks.status).toBe(200);
    expect((yearLinks.data.links as Array<{ id: string }>).map(l => l.id)).toEqual([bareYearTargetId]);

    const zeroLinks = await apiReq("GET", `/api/v1/atoms/${bareLeadingZeroId}/links?kind=supersedes`, { cookie: adaCookie });
    expect(zeroLinks.status).toBe(200);
    expect(zeroLinks.data.links).toEqual([]);

    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await signInAs(p, ADA.name, ADA.password);
      await resize(p, { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }, "true");

      // Superseded target shows Read-mode strip + Replaced by from bare unquoted notes.
      await p.go(`${origin}/atoms/${bareOldId}`);
      await waitFrame(p, `document.querySelector('article.md-preview') !== null`);
      expect(await p.until(`document.querySelector('.draft-bar') !== null`, 6_000)).toBe(true);
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelector('[aria-labelledby="inspector-replaced-by-${bareOldId}"]') !== null`, 6_000)).toBe(true);
      const replacedText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="inspector-replaced-by-${bareOldId}"]')?.textContent ?? ""`);
      expect(replacedText).toContain("Bare replacer alias.md");
      expect(replacedText).toContain("Bare replacer mixed.md");

      // Bare alias renders as resolved button with alias text in both Info and reader head.
      await p.go(`${origin}/atoms/${bareNewAliasId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-note-link[data-supersedes-key="bare target plan"]') !== null`);
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelectorAll('button.note-link').length === 1`, 3_000)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('button.note-link')?.textContent?.trim() ?? ""`)).toBe("bare alias");
      expect(await frameEval<string>(p, `document.querySelector('button.md-prop-note-link')?.textContent?.trim() ?? ""`)).toBe("bare alias");

      // Mixed bare list shows resolved link, unresolved `[[Missing bare target]]` (never `[["..."]]`), and `Plain bare note`.
      await p.go(`${origin}/atoms/${bareMixedId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-note-link[data-supersedes-key="bare target plan"]') !== null`);
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelectorAll('button.note-link').length === 1`, 3_000)).toBe(true);
      expect(await frameEval<number>(p, `document.querySelectorAll('button.md-prop-note-link').length`)).toBe(1);
      const infoSupText = await p.evaluate<string>(`document.querySelector('.prop-supersedes-list')?.textContent ?? ""`);
      expect(infoSupText).toContain("Bare target plan");
      expect(infoSupText).toContain("[[Missing bare target]]");
      expect(infoSupText).toContain("Plain bare note");
      expect(infoSupText).not.toContain('[["Missing bare target"]]');
      const headSupText = await frameEval<string>(p, `document.querySelector('.md-prop-supersedes-list')?.textContent ?? ""`);
      expect(headSupText).toContain("Bare target plan");
      expect(headSupText).toContain("[[Missing bare target]]");
      expect(headSupText).toContain("Plain bare note");
      expect(headSupText).not.toContain('[["Missing bare target"]]');

      // Bare safe integer target `2026.md` shows strip + Replaced by from `[[2026]]`.
      await p.go(`${origin}/atoms/${bareYearTargetId}`);
      await waitFrame(p, `document.querySelector('article.md-preview') !== null`);
      expect(await p.until(`document.querySelector('.draft-bar') !== null`, 6_000)).toBe(true);
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelector('[aria-labelledby="inspector-replaced-by-${bareYearTargetId}"]') !== null`, 6_000)).toBe(true);
      const yearReplacedText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="inspector-replaced-by-${bareYearTargetId}"]')?.textContent ?? ""`);
      expect(yearReplacedText).toContain("Year replacer.md");

      // Bare safe integer `[[2026]]` renders as resolved button `2026` in both Info and reader head.
      await p.go(`${origin}/atoms/${bareYearReplacerId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-note-link[data-supersedes-key="2026"]') !== null`);
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelectorAll('button.note-link').length === 1`, 3_000)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('button.note-link')?.textContent?.trim() ?? ""`)).toBe("2026");
      expect(await frameEval<string>(p, `document.querySelector('button.md-prop-note-link')?.textContent?.trim() ?? ""`)).toBe("2026");

      // Unresolved bare safe integer `[[2027]]` renders as plain text `[[2027]]` (not nested).
      await p.go(`${origin}/atoms/${bareYearMissingId}`);
      await waitFrame(p, `document.querySelector('.md-prop-supersedes-list') !== null`);
      await openInfoIfClosed(p);
      expect(await p.until(`document.querySelector('.prop-supersedes-list') !== null`, 3_000)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('.prop-supersedes-list')?.textContent?.trim() ?? ""`)).toBe("[[2027]]");
      expect(await frameEval<string>(p, `document.querySelector('.md-prop-supersedes-list')?.textContent?.trim() ?? ""`)).toBe("[[2027]]");
    } finally {
      await p.close();
    }
  }, 60_000);
});

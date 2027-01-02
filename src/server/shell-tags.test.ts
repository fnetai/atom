// Real-Chrome E2E tests for GR8: `#` tag search, `Tagged “…”`, quiet lines (`more: true` and
// `common: true`), pressable tag chips in Info and the built-in Markdown reader iframe, `Back`/`Esc`
// focus return, `Both tagged “…”` in Info Related, zero-oracle isolation, and 3-size light/dark shots.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  expectFocus,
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
requireChromeInCi(chrome, "Tags UI Chrome test: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "ada@atom.test", password: "ada-tags-ui-password-123" };
const ADMIN = { name: "admin@atom.test", password: "admin-tags-ui-password-123" };
const PICS_DIR = process.env.TAGS_PICS_DIR ?? join(process.cwd(), "..", "shell-pictures", "tags");

let atom: Started | undefined;
let origin = "";
let adaDir: Id;
let adaCookie = "";
let adaGuard = "";
let folderId: Id;
let hiddenFolderId: Id;
let heatingNoteId: Id;
let kitchenNoteId: Id;
let houseOnlyNoteId: Id;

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
  if (process.env.SAVE_TAGS_PICS !== "1") return;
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

async function frameEval<T>(p: Page, expr: string, frameTouch = false): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(
    `document.querySelector(".frame-host iframe[data-frame-state='shown']")?.src ?? null`,
  );
  if (!shownSrc) throw new Error("No visible app iframe");
  const { targetInfos } = (await p.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  };
  const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
  if (iframeTarget) {
    const { sessionId } = (await p.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as { sessionId: string };
    try {
      if (frameTouch) {
        await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
      }
      const res = (await p.send(
        "Runtime.evaluate",
        { expression: expr, returnByValue: true, awaitPromise: true },
        sessionId,
      )) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      }
      return res.result!.value;
    } finally {
      await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
  const tree = (await p.send("Page.getFrameTree")) as {
    frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
  };
  const appFrame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
  if (!appFrame) throw new Error("No sandboxed app iframe found");
  const world = (await p.send("Page.createIsolatedWorld", {
    frameId: appFrame.frame.id,
    worldName: "tags-probe",
    grantUniveralAccess: false,
  })) as { executionContextId: number };
  const res = (await p.send("Runtime.evaluate", {
    contextId: world.executionContextId,
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  }
  return res.result!.value;
}

async function waitFrame(p: Page, readyExpr: string): Promise<void> {
  expect(await p.until(`document.querySelector(".frame-host iframe[data-frame-state='shown']") !== null`)).toBe(true);
  const deadline = Date.now() + 8_000;
  let last = "not ready";
  while (Date.now() < deadline) {
    try {
      if (await frameEval<boolean>(p, `Boolean(${readyExpr})`)) return;
      last = "predicate false";
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await nextFrames(p, 2);
  }
  throw new Error(`Frame did not satisfy ${readyExpr} (${last})`);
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

async function pressKey(p: Page, key: string, code = key, keyCode = 0): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
}

async function openInfoIfClosed(p: Page): Promise<void> {
  const hasProps = await p.evaluate<boolean>(`document.querySelector('button.tag-chip[data-tag="heating"]') !== null`);
  if (hasProps) return;
  const pressed = await clickWhen(
    p,
    `[...document.querySelectorAll('button')].find(b => {
      const label = b.getAttribute("aria-label") ?? "";
      return label === "Info" || label.startsWith("Info ") || b.textContent?.trim() === "Info";
    })`,
  );
  expect(pressed).toBe(true);
  expect(await p.until(`document.querySelector('button.tag-chip[data-tag="heating"]') !== null`)).toBe(true);
}

(chrome ? describe : describe.skip)("GR8: # in Search, pressable tags in Info & reader, and Related wording", () => {
  beforeAll(async () => {
    atom = await start(
      testSettings({
        AVIOOS_STORE: ":memory:",
        AVIOOS_PORT: "0",
      }),
      log,
    );
    origin = `http://localhost:${atom.port}`;
    const users = (await atom.kernel.byUrn("users"))!;

    // 1. Setup admin via `/api/v1/setup`.
    const setupRes = await apiReq("POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: ADMIN.name, password: ADMIN.password },
    });
    expect(setupRes.status).toBe(201);
    const adminSi = await apiReq("POST", "/api/v1/sign-in/password", {
      body: { name: ADMIN.name, password: ADMIN.password },
    });
    expect(adminSi.status).toBe(200);
    const adminCookie = adminSi.cookie!;
    const adminGuard = String(adminSi.data.guard);

    // 2. Create non-admin Ada and set her password.
    const adaMade = await apiReq("POST", "/api/v1/atoms", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { parent_id: users.id, doc: { name: ADA.name, type: "atom.user" } },
    });
    expect(adaMade.status).toBe(201);
    const adaId = String(adaMade.data.id) as Id;
    const pwRes = await apiReq("PUT", `/api/v1/users/${adaId}/password`, {
      cookie: adminCookie,
      guard: adminGuard,
      body: { password: ADA.password, current: ADMIN.password },
    });
    expect(pwRes.status).toBe(200);

    // 3. Sign in as Ada and locate her My Atoms directory.
    const si = await apiReq("POST", "/api/v1/sign-in/password", {
      body: { name: ADA.name, password: ADA.password },
    });
    expect(si.status).toBe(200);
    adaCookie = si.cookie!;
    adaGuard = String(si.data.guard);
    adaDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, adaId))!.id;

    // 4. Create Ada's visible folder and an admin-only hidden folder (zero-oracle).
    const folderRes = await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: adaDir, doc: { name: "Home notes", type: "atom.folder" } },
    });
    expect(folderRes.status).toBe(201);
    folderId = String(folderRes.data.id);

    const hiddenRes = await apiReq("POST", "/api/v1/atoms", {
      cookie: adminCookie,
      guard: adminGuard,
      body: { parent_id: null, doc: { name: "Private Admin", type: "atom.folder" } },
    });
    expect(hiddenRes.status).toBe(201);
    hiddenFolderId = String(hiddenRes.data.id);
    const rootUser = (await atom.kernel.byUrn("user/root"))!.id;
    const rbac = (await atom.kernel.byUrn("rbac"))!.id;
    const adminsGroup = (await atom.kernel.byUrn("group/administrators"))!.id;
    const ownerRole = (await atom.kernel.byUrn("role/owner"))!.id;
    const hList = await atom.kernel.create({ parent_id: rbac, doc: { name: hiddenFolderId, type: "atom.rbac" } }, rootUser);
    await atom.kernel.create({ parent_id: hList.id, doc: { name: adminsGroup, type: "atom.rbac.group", role_id: ownerRole } }, rootUser);

    const makeNote = async (name: string, frontmatter: string, body: string): Promise<Id> => {
      const res = await apiReq("POST", "/api/v1/atoms", {
        cookie: adaCookie,
        guard: adaGuard,
        body: { parent_id: folderId, doc: { name, type: "atom.file.markdown", text: `---\n${frontmatter}\n---\n\n${body}` } },
      });
      expect(res.status).toBe(201);
      return String(res.data.id);
    };

    // 4 visible notes for Ada:
    // - house: 3/4 (75%) -> common: true!
    // - heating: 2/4 (50%) -> common: false, surfaces "Both tagged “heating”" in Related!
    // - garden: 1/4
    // - kitchen: 1/4 (written in comma-separated string form)
    heatingNoteId = await makeNote(
      "Boiler service.md",
      `date: 2027-01-01\ntags:\n  - house\n  - heating\n  - garden`,
      "# Boiler service\n\nAnnual check and radiator bleed checklist.",
    );
    kitchenNoteId = await makeNote(
      "Kitchen radiators.md",
      `tags: "house, heating, kitchen"`,
      "# Kitchen radiators\n\nReplaced thermostatic valve under the window.",
    );
    houseOnlyNoteId = await makeNote(
      "Paint list.md",
      `tags:\n  - house`,
      "# Paint list\n\nHallway matte white and kitchen satin.",
    );
    await apiReq("POST", "/api/v1/atoms", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { parent_id: folderId, doc: { name: "Plain note.md", type: "atom.file.markdown", text: "# Plain\n\nNo tags here." } },
    });

    // Hidden admin-only notes trying to poison counts/spellings/list.
    for (let i = 0; i < 6; i++) {
      const res = await apiReq("POST", "/api/v1/atoms", {
        cookie: adminCookie,
        guard: adminGuard,
        body: {
          parent_id: hiddenFolderId,
          doc: {
            name: `Secret ${i}.md`,
            type: "atom.file.markdown",
            text: `---\ntags:\n  - HEATING\n  - secret-only\n---\n\nAdmin only.`,
          },
        },
      });
      expect(res.status).toBe(201);
    }
  });

  afterAll(async () => {
    await atom?.stop();
  });

  test("desktop: # list, Tagged “house” common line, Info/reader chips, Esc/Back focus return, Related, and zero search/query calls", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await signInAs(p, ADA.name, ADA.password);
      await resize(p, { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }, "true");

      // Open Boiler service.md (has list tags: house, heating, garden).
      await p.go(`${origin}/atoms/${heatingNoteId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-tag-chip[data-tag="heating"]') !== null`);
      await openInfoIfClosed(p);
      await p.until(`document.querySelector(".inspector-links")?.textContent?.includes("Both tagged") === true`, 6000);

      // Info Related must say `Both tagged “heating”` (curly quotes, no `#`).
      const linksText = await p.evaluate<string>(`document.querySelector(".inspector-links")?.textContent ?? ""`);
      expect(linksText).toContain("Both tagged “heating”");
      expect(linksText).not.toContain("#heating");
      expect(kitchenNoteId.length).toBeGreaterThan(0);
      expect(houseOnlyNoteId.length).toBeGreaterThan(0);

      // Reader & Info tag chips use real <button> and --accent-ink.
      const chipAccent = await p.evaluate<string>(`getComputedStyle(document.querySelector('button.tag-chip[data-tag="heating"]')).color`);
      const accentInk = await p.evaluate<string>(`(() => {
        const tmp = document.createElement("span");
        tmp.style.color = "var(--accent-ink)";
        document.body.append(tmp);
        const c = getComputedStyle(tmp).color;
        tmp.remove();
        return c;
      })()`);
      expect(chipAccent).toBe(accentInk);

      // Save desktop light & dark note + Info screenshots.
      await setScheme(p, "light");
      await saveShot(p, "desktop-light-note-info.png");
      await setScheme(p, "dark");
      await saveShot(p, "desktop-dark-note-info.png");
      await setScheme(p, "light");

      // Empty Search hint mentions > and #.
      await pressFindKey(p);
      expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector(".find-hint")?.textContent?.trim() ?? ""`)).toBe(
        "Type > for commands, # for tags",
      );

      // Type `#`: lists visible tags with counts, zero hidden tags, zero search/query calls.
      await p.evaluate(`performance.clearResourceTimings()`);
      await typeInPage(p, "#", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('[aria-labelledby="find-group-tags"]') !== null`)).toBe(true);
      const tagsText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="find-group-tags"]')?.textContent ?? ""`);
      expect(tagsText).toContain("Tags");
      expect(tagsText).toContain("house");
      expect(tagsText).toContain("heating");
      expect(tagsText).toContain("garden");
      expect(tagsText).toContain("kitchen");
      expect(tagsText).not.toContain("secret-only");
      expect(tagsText).not.toContain("HEATING");

      // Save desktop light/dark `#` tag list screenshots.
      await setScheme(p, "light");
      await saveShot(p, "desktop-light-search-tags.png");
      await setScheme(p, "dark");
      await saveShot(p, "desktop-dark-search-tags.png");
      await setScheme(p, "light");

      // Narrow with `#hea` -> only `heating`, and `#zzz-no-such-tag` -> empty state.
      await p.evaluate(`(() => { const el = document.querySelector('.find-input'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await typeInPage(p, "#hea", { selector: ".find-input" });
      expect(await p.until(`(() => { const t = document.querySelector('[aria-labelledby="find-group-tags"]')?.textContent ?? ''; return t.includes('heating') && !t.includes('garden'); })()`)).toBe(true);
      await p.evaluate(`(() => { const el = document.querySelector('.find-input'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await typeInPage(p, "#zzz-no-such-tag", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('.find-body')?.textContent?.includes('Nothing matches “#zzz-no-such-tag”.') === true`)).toBe(true);
      const forbiddenCalls = await p.evaluate<string[]>(
        `performance.getEntriesByType("resource").map(r => r.name).filter(u => u.includes("/api/v1/search") || u.includes("/api/v1/query"))`,
      );
      expect(forbiddenCalls).toEqual([]);

      // Back to `#` and open `house` -> heading `Tagged “house”` + common quiet line.
      await p.evaluate(`(() => { const el = document.querySelector('.find-input'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await typeInPage(p, "#", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('#find-opt-tag\\\\:house') !== null`)).toBe(true);
      await pressMouse(p, `document.querySelector('#find-opt-tag\\\\:house')`);
      expect(await p.until(`document.querySelector('[aria-labelledby="find-group-tag-notes"]')?.textContent?.includes('Used on most notes here, so it does not link notes automatically.') === true`)).toBe(true);
      const houseGroupText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="find-group-tag-notes"]')?.textContent ?? ""`);
      expect(houseGroupText).toContain("Tagged “house”");
      expect(houseGroupText).toContain("Boiler service.md");
      expect(houseGroupText).toContain("Kitchen radiators.md");
      expect(houseGroupText).toContain("Paint list.md");

      // Save desktop light/dark `Tagged “house”` screenshots.
      await setScheme(p, "light");
      await saveShot(p, "desktop-light-tagged-common.png");
      await setScheme(p, "dark");
      await saveShot(p, "desktop-dark-tagged-common.png");
      await setScheme(p, "light");

      // Clicking Back inside Search returns to Tags list with focus in input and `house` selected.
      await pressMouse(p, `[...document.querySelectorAll('.find-bar button')].find(b => b.textContent?.trim() === 'Back')`);
      expect(await p.until(`document.querySelector('#find-group-tags') !== null`)).toBe(true);
      expect(await p.evaluate<string | null>(`document.querySelector('#find-opt-tag\\\\:house')?.getAttribute('aria-selected') ?? null`)).toBe("true");
      await expectFocus(p, `document.activeElement === document.querySelector('.find-input')`, { label: "focus in Search input after Back" });
      await pressKey(p, "Escape", "Escape", 27);
      expect(await p.until(`document.querySelector('.find-box') === null`)).toBe(true);

      // Info chip -> `Tagged “heating”` (no common note) -> Esc returns focus to Info chip!
      await pressMouse(p, `document.querySelector('button.tag-chip[data-tag="heating"]')`);
      expect(await p.until(`document.querySelector('[aria-labelledby="find-group-tag-notes"]')?.textContent?.includes('Tagged “heating”') === true`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('[aria-labelledby="find-group-tag-notes"]')?.textContent ?? ""`)).not.toContain(
        "Used on most notes here",
      );
      await pressKey(p, "Escape", "Escape", 27);
      expect(await p.until(`document.querySelector('.find-box') === null`)).toBe(true);
      await expectFocus(
        p,
        `document.activeElement === document.querySelector('button.tag-chip[data-tag="heating"]')`,
        { label: "focus returns to Info heating chip after Esc" },
      );

      // Info chip -> Back returns focus to Info chip!
      await pressMouse(p, `document.querySelector('button.tag-chip[data-tag="heating"]')`);
      expect(await p.until(`document.querySelector('[aria-labelledby="find-group-tag-notes"]')?.textContent?.includes('Tagged “heating”') === true`)).toBe(true);
      await pressMouse(p, `[...document.querySelectorAll('.find-bar button')].find(b => b.textContent?.trim() === 'Back')`);
      expect(await p.until(`document.querySelector('.find-box') === null`)).toBe(true);
      await expectFocus(
        p,
        `document.activeElement === document.querySelector('button.tag-chip[data-tag="heating"]')`,
        { label: "focus returns to Info heating chip after Back" },
      );

      // Reader iframe chip -> `Tagged “heating”` -> Esc returns focus inside iframe to pressed chip!
      // Click `Try again` if the fast automated sequence crossed the 10/s per-user links limit.
      const waitTaggedHeating = async (): Promise<void> => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const hit = await p.evaluate<boolean>(
            `document.querySelector('[aria-labelledby="find-group-tag-notes"]')?.textContent?.includes('Tagged “heating”') === true`,
          );
          if (hit) return;
          const retry = await p.evaluate<boolean>(
            `Boolean([...document.querySelectorAll('.find-box button')].find(b => b.textContent?.trim() === 'Try again'))`,
          );
          if (retry) {
            await pressMouse(p, `[...document.querySelectorAll('.find-box button')].find(b => b.textContent?.trim() === 'Try again')`);
          }
          await nextFrames(p, 2);
        }
        throw new Error("Timed out waiting for Tagged “heating”");
      };
      const readerChipPt = await framePointOf(p, `button.md-prop-tag-chip[data-tag="heating"]`);
      await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: readerChipPt.x, y: readerChipPt.y });
      // mouse-at: a tag chip inside the app's frame, which pressMouse() cannot reach
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: readerChipPt.x, y: readerChipPt.y, button: "left", clickCount: 1 });
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: readerChipPt.x, y: readerChipPt.y, button: "left", clickCount: 1 });
      await waitTaggedHeating();
      await pressKey(p, "Escape", "Escape", 27);
      expect(await p.until(`document.querySelector('.find-box') === null`)).toBe(true);
      await expectFocus(
        p,
        `document.activeElement === document.querySelector(".frame-host iframe[data-frame-state='shown']")`,
        { label: "focus returns to reader iframe after Esc" },
      );
      const waitInnerFocus = async (): Promise<string | null> => {
        const end = Date.now() + 3_000;
        while (Date.now() < end) {
          const v = await frameEval<string | null>(p, `document.activeElement?.getAttribute?.("data-tag") ?? null`);
          if (v === "heating") return v;
          await nextFrames(p, 1);
        }
        return await frameEval<string | null>(p, `document.activeElement?.getAttribute?.("data-tag") ?? null`);
      };
      expect(await waitInnerFocus()).toBe("heating");

      // Reader iframe chip -> Back returns focus inside iframe to pressed chip!
      const readerChipPt2 = await framePointOf(p, `button.md-prop-tag-chip[data-tag="heating"]`);
      await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: readerChipPt2.x, y: readerChipPt2.y });
      // mouse-at: a tag chip inside the app's frame, which pressMouse() cannot reach
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: readerChipPt2.x, y: readerChipPt2.y, button: "left", clickCount: 1 });
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: readerChipPt2.x, y: readerChipPt2.y, button: "left", clickCount: 1 });
      await waitTaggedHeating();
      await pressMouse(p, `[...document.querySelectorAll('.find-bar button')].find(b => b.textContent?.trim() === 'Back')`);
      expect(await p.until(`document.querySelector('.find-box') === null`)).toBe(true);
      await expectFocus(
        p,
        `document.activeElement === document.querySelector(".frame-host iframe[data-frame-state='shown']")`,
        { label: "focus returns to reader iframe after Back" },
      );
      expect(await waitInnerFocus()).toBe("heating");

      // Clicking a note row in `Tagged “heating”` opens that note (comma-separated tags note renders pressable chips).
      await pressMouse(p, `document.querySelector('button.tag-chip[data-tag="heating"]')`);
      await waitTaggedHeating();
      expect(await p.until(`document.querySelector('#find-opt-tagnote\\\\:${kitchenNoteId}') !== null`)).toBe(true);
      await pressMouse(p, `document.querySelector('#find-opt-tagnote\\\\:${kitchenNoteId}')`);
      expect(await p.until(`location.pathname === '/atoms/${kitchenNoteId}'`)).toBe(true);
      await waitFrame(p, `document.querySelector('button.md-prop-tag-chip[data-tag="kitchen"]') !== null`);
      expect(await frameEval<string[]>(p, `[...document.querySelectorAll('button.md-prop-tag-chip')].map(b => b.dataset.tag)`)).toEqual([
        "house",
        "heating",
        "kitchen",
      ]);

      // Tablet (820x1180) light/dark captures.
      await resize(p, { width: 820, height: 1180, mobile: false, deviceScaleFactor: 1 }, "true");
      await p.go(`${origin}/atoms/${heatingNoteId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-tag-chip[data-tag="heating"]') !== null`);
      await setScheme(p, "light");
      await saveShot(p, "tablet-light-reader.png");
      await setScheme(p, "dark");
      await saveShot(p, "tablet-dark-reader.png");
      await pressFindKey(p);
      expect(await p.until(`document.querySelector('.find-input') !== null`)).toBe(true);
      await typeInPage(p, "#", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('#find-group-tags') !== null`)).toBe(true);
      await setScheme(p, "light");
      await saveShot(p, "tablet-light-search-tags.png");
      await setScheme(p, "dark");
      await saveShot(p, "tablet-dark-search-tags.png");
    } finally {
      await p.close();
    }
  }, 60_000);

  test("phone (390x844, coarse): 44 pt tag chips, no overflow, Tags touch button, and incomplete list quiet line", async () => {
    // Seed 56 distinct tags so GET /api/v1/tags?limit=50 returns `more: true`.
    const batch1 = Array.from({ length: 30 }, (_, i) => `topic-${String(i + 1).padStart(2, "0")}`);
    const batch2 = Array.from({ length: 26 }, (_, i) => `topic-${String(i + 31).padStart(2, "0")}`);
    for (const [name, tags] of [
      ["Many tags 1.md", batch1],
      ["Many tags 2.md", batch2],
    ] as const) {
      const res = await apiReq("POST", "/api/v1/atoms", {
        cookie: adaCookie,
        guard: adaGuard,
        body: {
          parent_id: folderId,
          doc: {
            name,
            type: "atom.file.markdown",
            text: `---\ntags:\n${tags.map(t => `  - ${t}`).join("\n")}\n---\n\nLots of tags.`,
          },
        },
      });
      expect(res.status).toBe(201);
    }

    const p = await openChrome(chrome!, { finePointer: false });
    try {
      await signInAs(p, ADA.name, ADA.password);
      await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await resize(p, { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 }, "true");
      await p.go(`${origin}/atoms/${heatingNoteId}`);
      await waitFrame(p, `document.querySelector('button.md-prop-tag-chip[data-tag="heating"]') !== null`);

      // Keep touch emulation attached to the OOPIF while verifying sizes and capturing reader shots.
      const shownSrc = await p.evaluate<string | null>(
        `document.querySelector(".frame-host iframe[data-frame-state='shown']")?.src ?? null`,
      );
      if (!shownSrc) throw new Error("No visible app iframe");
      const { targetInfos } = (await p.send("Target.getTargets")) as {
        targetInfos: Array<{ targetId: string; type: string; url: string }>;
      };
      const iframeTarget = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
      if (!iframeTarget) throw new Error("No OOPIF target for reader iframe");
      const { sessionId } = (await p.send("Target.attachToTarget", { targetId: iframeTarget.targetId, flatten: true })) as { sessionId: string };
      try {
        await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
        const evalRes = (await p.send(
          "Runtime.evaluate",
          {
            expression: `(() => {
              const btns = [...document.querySelectorAll('button.md-prop-tag-chip')];
              const wrap = btns[0]?.closest('.md-prop-chips');
              const rowGap = wrap ? getComputedStyle(wrap).rowGap : "";
              let hitAboveAll = true;
              let hitBelowAll = true;
              for (const b of btns) {
                b.scrollIntoView({ block: "center" });
                const r = b.getBoundingClientRect();
                const cx = r.left + r.width / 2;
                if (document.elementFromPoint(cx, r.top - 5) !== b) hitAboveAll = false;
                if (document.elementFromPoint(cx, r.bottom + 5) !== b) hitBelowAll = false;
              }
              const minW = Math.min(...btns.map(b => b.getBoundingClientRect().width));
              const minH = Math.min(...btns.map(b => b.getBoundingClientRect().height));
              const maxH = Math.max(...btns.map(b => b.getBoundingClientRect().height));
              const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
              return { minW, minH, maxH, rowGap, hitAboveAll, hitBelowAll, overflow };
            })()`,
            returnByValue: true,
            awaitPromise: true,
          },
          sessionId,
        )) as { result?: { value: { minW: number; minH: number; maxH: number; rowGap: string; hitAboveAll: boolean; hitBelowAll: boolean; overflow: boolean } } };
        const readerMetrics = evalRes.result!.value;
        expect(readerMetrics.minW).toBeGreaterThanOrEqual(44);
        expect(readerMetrics.minH).toBeGreaterThanOrEqual(30);
        expect(readerMetrics.maxH).toBeLessThanOrEqual(35);
        expect(readerMetrics.rowGap).toBe("12px");
        expect(readerMetrics.hitAboveAll).toBe(true);
        expect(readerMetrics.hitBelowAll).toBe(true);
        expect(readerMetrics.overflow).toBe(false);

        await setScheme(p, "light");
        await saveShot(p, "phone-light-reader.png");
        await setScheme(p, "dark");
        await saveShot(p, "phone-dark-reader.png");
      } finally {
        await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }

      // Open Info on phone and check slim 2rem chips with 44 pt hit target + capture light/dark phone Info shots.
      await openInfoIfClosed(p);
      await p.until(`document.querySelector(".inspector-links")?.textContent?.includes("Both tagged") === true`, 6000);
      const infoMetrics = await p.evaluate<{ minW: number; minH: number; maxH: number; rowGap: string; hitAboveAll: boolean; hitBelowAll: boolean; overflow: boolean }>(`(() => {
        const btns = [...document.querySelectorAll('button.tag-chip')];
        const wrap = btns[0]?.closest('.prop-chips');
        const rowGap = wrap ? getComputedStyle(wrap).rowGap : "";
        let hitAboveAll = true;
        let hitBelowAll = true;
        for (const b of btns) {
          b.scrollIntoView({ block: "center" });
          const r = b.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          if (document.elementFromPoint(cx, r.top - 5) !== b) hitAboveAll = false;
          if (document.elementFromPoint(cx, r.bottom + 5) !== b) hitBelowAll = false;
        }
        const minW = Math.min(...btns.map(b => b.getBoundingClientRect().width));
        const minH = Math.min(...btns.map(b => b.getBoundingClientRect().height));
        const maxH = Math.max(...btns.map(b => b.getBoundingClientRect().height));
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        return { minW, minH, maxH, rowGap, hitAboveAll, hitBelowAll, overflow };
      })()`);
      expect(infoMetrics.minW).toBeGreaterThanOrEqual(44);
      expect(infoMetrics.minH).toBeGreaterThanOrEqual(30);
      expect(infoMetrics.maxH).toBeLessThanOrEqual(35);
      expect(infoMetrics.rowGap).toBe("12px");
      expect(infoMetrics.hitAboveAll).toBe(true);
      expect(infoMetrics.hitBelowAll).toBe(true);
      expect(infoMetrics.overflow).toBe(false);

      await setScheme(p, "light");
      await saveShot(p, "phone-light-info.png");
      await setScheme(p, "dark");
      await saveShot(p, "phone-dark-info.png");

      // Open Search via ⌘K / Ctrl+K -> touch bar shows both Commands and Tags buttons.
      await pressFindKey(p);
      expect(await p.until(`document.querySelector('.find-hint-touch') !== null`)).toBe(true);
      const touchBtns = await p.evaluate<string[]>(`[...document.querySelectorAll('.find-hint-touch button')].map(b => b.textContent?.trim())`);
      expect(touchBtns).toEqual(["Commands", "Tags"]);

      // Tap Tags -> writes `#`, lists 50 tags, shows exact incomplete-list quiet line!
      await pressMouse(p, `[...document.querySelectorAll('.find-hint-touch button')].find(b => b.textContent?.trim() === 'Tags')`);
      expect(await p.until(`document.body.textContent?.includes('There are more tags. Type to narrow the list.') === true`)).toBe(true);
      const phoneOverflow = await p.evaluate<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`);
      expect(phoneOverflow).toBe(false);

      await setScheme(p, "light");
      await saveShot(p, "phone-light-search-tags-more.png");
      await setScheme(p, "dark");
      await saveShot(p, "phone-dark-search-tags-more.png");
    } finally {
      await p.close();
    }
  }, 60_000);

  test("switching tags never displays stale notes under the new heading while loading", async () => {
    const p = await openChrome(chrome!, { finePointer: true });
    try {
      await signInAs(p, ADA.name, ADA.password);
      await resize(p, { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }, "true");
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelector(".shell") !== null`)).toBe(true);

      await pressFindKey(p);
      expect(await p.until(`document.querySelector('.find-input') !== null`)).toBe(true);
      await typeInPage(p, "#", { selector: ".find-input" });
      expect(await p.until(`document.querySelector('#find-opt-tag\\\\:house') !== null`)).toBe(true);

      // Load tag A (`house`) so Paint list.md is in tagNotes.
      await pressMouse(p, `document.querySelector('#find-opt-tag\\\\:house')`);
      expect(await p.until(`document.querySelector('#find-group-tag-notes')?.textContent?.includes('Tagged “house”') === true`)).toBe(true);
      expect(await p.until(`document.querySelector('#find-opt-tagnote\\\\:${houseOnlyNoteId}') !== null`)).toBe(true);

      // Return to the Tags list and hold tag B (`heating`) responses.
      await pressMouse(p, `[...document.querySelectorAll('.find-bar button')].find(b => b.textContent?.trim() === 'Back')`);
      expect(await p.until(`document.querySelector('#find-opt-tag\\\\:heating') !== null`)).toBe(true);
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        const pending = [];
        window.__heldTagNotes = 0;
        window.__releaseTagNotes = () => {
          window.fetch = orig;
          while (pending.length > 0) pending.shift()();
        };
        window.fetch = (url, init) => {
          const s = String(url);
          if (s.includes("/api/v1/tags/notes") && s.includes("tag=heating")) {
            window.__heldTagNotes++;
            return new Promise(resolve => {
              pending.push(() => resolve(orig(url, init)));
            });
          }
          return orig(url, init);
        };
      })()`);

      const pathBefore = await p.evaluate<string>(`location.pathname`);
      await pressMouse(p, `document.querySelector('#find-opt-tag\\\\:heating')`);
      expect(await p.until(`window.__heldTagNotes === 1`)).toBe(true);
      await nextFrames(p, 2);

      // While `heating` is still loading, zero rows from `house` may appear and Enter must do nothing.
      const heldState = await p.evaluate<{ options: number; hasPaint: boolean; hasGroup: boolean }>(`({
        options: document.querySelectorAll('.find-results [role="option"]').length,
        hasPaint: document.querySelector('.find-results')?.textContent?.includes('Paint list.md') === true,
        hasGroup: document.querySelector('[aria-labelledby="find-group-tag-notes"]') !== null,
      })`);
      expect(heldState.options).toBe(0);
      expect(heldState.hasPaint).toBe(false);
      expect(heldState.hasGroup).toBe(false);

      await pressKey(p, "Enter", "Enter", 13);
      await nextFrames(p, 2);
      expect(await p.evaluate<boolean>(`document.querySelector('.find-box') !== null`)).toBe(true);
      expect(await p.evaluate<string>(`location.pathname`)).toBe(pathBefore);

      // Release `heating` and verify its real notes render without Paint list.md.
      await p.evaluate(`window.__releaseTagNotes()`);
      expect(await p.until(`document.querySelector('#find-opt-tagnote\\\\:${heatingNoteId}') !== null`)).toBe(true);
      expect(await p.until(`document.querySelector('#find-opt-tagnote\\\\:${kitchenNoteId}') !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector('.find-results')?.textContent?.includes('Paint list.md') === true`)).toBe(false);
    } finally {
      await p.close();
    }
  }, 60_000);
});

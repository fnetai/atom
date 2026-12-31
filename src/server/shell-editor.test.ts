// FL15, FL16, SH17, UX2, UX3, UX4, UX19 (#297 Part 4): real-Chrome E2E tests for `@avioos/editor`
// and per-user Drafts — zero-CodeMirror read mode across Markdown/JSON/YAML/text, shell `Done`
// button & `"You have a draft that is not saved"` badge, 300 KiB blur draft flush inside the 1 s
// retiring window, serialized held-PUT protection against Save/Discard resurrection, Format 15
// `base` conflict detection & silent 412 auto-retry on rename, `base: null` fail-closed conflict,
// `> 1 MiB` plain-language draft notice, and 3-viewport (phone/tablet/desktop) light & dark checks.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { packDeterministicTgz } from "./apps/builtin-pack";
import { digestOf, guardOf } from "./secrets";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, openChrome, requireChromeInCi, resize, shellReady, showPasswordSignIn, untilFrameLaidOut, untilLaidOut, type Page } from "./testing/chrome";

const ADMIN_PASS = "editor-e2e-admin-2026";
const silentLog: Log = { info() {}, error() {} };

interface Session {
  cookie: string;
  guard: string;
  userId: Id;
}

async function req(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: Session; body?: unknown; rawBody?: Uint8Array; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, ...(opts.headers ?? {}) };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") headers["x-atom-guard"] = opts.session.guard;
    if (!headers.origin) headers.origin = atom.origin;
  }
  let payload: Uint8Array | string | undefined;
  if (opts.rawBody !== undefined) {
    payload = opts.rawBody;
  } else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(opts.body);
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch {}
    // timer-wait: polling interval inside waitUntil helper for CDP/server state convergence
    await Bun.sleep(40);
  }
  return false;
}

type ButtonVisualState = "rest" | "hover" | "active";

async function waitForButtonState(
  evalIn: <T>(expr: string) => Promise<T>,
  sel: string,
  state: ButtonVisualState,
  context: string,
  timeoutMs = 5_000,
): Promise<{ x: number; y: number; bg: string }> {
  type Sample = { exists: boolean; hover: boolean; active: boolean; running: number; bg: string; x: number; y: number };
  let last: Sample | null = null;
  const settled = await waitUntil(async () => {
    const s = await evalIn<Sample>(`(() => {
      const b = document.querySelector(${JSON.stringify(sel)});
      if (!b) return { exists: false, hover: false, active: false, running: 0, bg: "", x: 0, y: 0 };
      const bg = getComputedStyle(b).backgroundColor;
      const running = b.getAnimations().filter(a => a.playState === "running" || a.pending).length;
      const r = b.getBoundingClientRect();
      return {
        exists: true,
        hover: b.matches(":hover"),
        active: b.matches(":active"),
        running,
        bg,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
      };
    })()`);
    last = s;
    if (!s.exists || s.running > 0) return false;
    if (state === "rest") return !s.hover && !s.active;
    if (state === "hover") return s.hover && !s.active;
    return s.active;
  }, timeoutMs);
  if (!settled || !last) {
    throw new Error(`${context} ${sel} never settled into ${state} state within ${timeoutMs} ms (last=${JSON.stringify(last)})`);
  }
  const done: Sample = last;
  return { x: done.x, y: done.y, bg: done.bg };
}

const chrome = chromeOf();
requireChromeInCi(chrome, "FL15/FL16 (#297 Part 4): CI has no Chrome to test @avioos/editor and drafts");

describe.skipIf(chrome === null)("FL15, FL16, SH17 (#297 Part 4): real-Chrome @avioos/editor, drafts, and 3-size light/dark audit", () => {
  let atom: Started;
  let page: Page;
  let admin: Session;
  let adminDirId: Id;

  let mdId: Id;
  let jsonId: Id;
  let yamlId: Id;
  let textId: Id;
  let bigDraftId: Id;
  let heldPutId: Id;
  let renameBaseId: Id;
  let nullBaseId: Id;
  let overOneMibId: Id;

  beforeAll(async () => {
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, {
      terminal: false,
      watch: { batchMs: 30, lookMs: 200 },
    });
    const setupRes = await req(atom, "POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASS },
      headers: { origin: atom.origin },
    });
    expect(setupRes.status).toBe(201);
    const uid = setupRes.body.user.id as Id;
    const s = await atom.kernel.transaction(tx => makeSession(tx, uid, "password"));
    admin = { cookie: `${atom.gate.cookie}=${s.token}`, guard: guardOf(atom.gate.key, digestOf(s.token)), userId: uid };
    adminDirId = (await req(atom, "GET", "/api/v1/me", { session: admin })).body.directory as Id;

    const makeFile = async (name: string, type: string, text: string): Promise<Id> =>
      (await req(atom, "POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDirId, doc: { name, type, text } } })).body.id;

    mdId = await makeFile("readme.md", "atom.file.markdown", "---\ntitle: Guide\nstatus: open\n---\n# Welcome\n\nRendered **Markdown** body.\n");
    jsonId = await makeFile("data.json", "atom.file.json", '{\n  "service": "atom",\n  "port": 443\n}\n');
    yamlId = await makeFile("config.yaml", "atom.file.yaml", "mode: fast\nitems:\n  - one\n  - two\n");
    textId = await makeFile("plain.txt", "atom.file.text", "Plain text content.\n");
    bigDraftId = await makeFile("large-blur.txt", "atom.file.text", "start\n");
    heldPutId = await makeFile("held-put.txt", "atom.file.text", "saved-initial\n");
    renameBaseId = await makeFile("rename-base.txt", "atom.file.text", "base-text\n");
    nullBaseId = await makeFile("null-base.txt", "atom.file.text", "rev1-text\n");
    overOneMibId = await makeFile("over-mib.txt", "atom.file.text", "small\n");

    page = await openChrome(chrome!);
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await page.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });

    await page.go(`${atom.origin}/`);
    expect(await page.until(`!!document.querySelector(".sign-in")`)).toBe(true);
    await showPasswordSignIn(page);
    await page.evaluate(`(() => {
      const inputs = [...document.querySelectorAll(".sign-in input")];
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(inputs[0], "admin@atom.test");
      set(inputs[1], ${JSON.stringify(ADMIN_PASS)});
    })()`);
    expect(await page.press("Sign in")).toBe(true);
    expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
  });

  let frameTouch = false;

  async function evalInAppFrame<T>(expression: string): Promise<T> {
    const shownSrc = await page.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
    if (!shownSrc) throw new Error("No shown iframe.app-frame");
    const { targetInfos } = (await page.send("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; url: string }>;
    };
    const target = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
    if (target) {
      const { sessionId } = (await page.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string };
      try {
        if (frameTouch) await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
        const res = (await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)) as {
          result?: { value: T };
          exceptionDetails?: { text: string; exception?: { description?: string } };
        };
        if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
        return res.result!.value;
      } finally {
        await page.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    const tree = (await page.send("Page.getFrameTree")) as {
      frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
    };
    const frame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
    if (!frame) throw new Error("No iframe found");
    const world = (await page.send("Page.createIsolatedWorld", { frameId: frame.frame.id, worldName: "probe", grantUniveralAccess: false })) as {
      executionContextId: number;
    };
    const res = (await page.send("Runtime.evaluate", { contextId: world.executionContextId, expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result!.value;
  }

  async function openRead(atomId: Id): Promise<void> {
    const targetPath = `/atoms/${atomId}`;
    if ((await page.evaluate<string>(`location.pathname`)) === targetPath) {
      await page.go(`${atom.origin}/`);
      expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
    }
    await page.go(`${atom.origin}${targetPath}`);
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
  }

  async function clickEdit(): Promise<void> {
    const before = await page.evaluate<string>(`document.querySelector("iframe.app-frame")?.src ?? ""`);
    expect(await clickWhen(page, `[...document.querySelectorAll(".atoms-bar-actions button, .phone-read-bar button, .top-bar button")].find(b => b.textContent.trim() === "Edit" || b.textContent.trim() === "Continue draft")`)).toBe(true);
    expect(await page.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(before)}`)).toBe(true);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`!!document.querySelector(".cm-content") && !!document.querySelector("[data-role='save']")`))).toBe(true);
  }

  async function clickDone(): Promise<void> {
    const before = await page.evaluate<string>(`document.querySelector("iframe.app-frame")?.src ?? ""`);
    expect(await page.until(`[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent.trim() === "Done")`)).toBe(true);
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].find(b => b.textContent.trim() === "Done");
      btn?.focus();
    })()`);
    expect(await page.press("Done")).toBe(true);
    expect(await page.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(before)}`)).toBe(true);
  }

  async function replaceEditorText(nextText: string): Promise<void> {
    await page.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    await evalInAppFrame(`(() => {
      const content = document.querySelector(".cm-content");
      content.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(content);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("insertText", false, ${JSON.stringify(nextText)});
    })()`);
  }

  test("FL16: read mode loads ZERO CodeMirror across Markdown, JSON, YAML, and plain text", async () => {
    for (const [id, selector, expectedText] of [
      [mdId, '[data-role="preview-content"] h1', "Welcome"],
      [jsonId, '[data-role="pane-tree"]', "service"],
      [yamlId, '[data-role="pane-tree"]', "mode"],
      [textId, '[data-role="read-text"]', "Plain text content."],
    ] as const) {
      await openRead(id);
      expect(await waitUntil(() => evalInAppFrame<boolean>(`(document.querySelector(${JSON.stringify(selector)})?.textContent ?? "").includes(${JSON.stringify(expectedText)})`))).toBe(true);
      const check = await evalInAppFrame<{ hasCm: boolean; editChunks: string[] }>(`({
        hasCm: !!document.querySelector(".cm-editor"),
        editChunks: performance
          .getEntriesByType("resource")
          .map(r => r.name)
          .filter(n => /\\/(edit|lang-[a-z]+)-[a-z0-9]+\\.js/.test(n)),
      })`);
      expect(check).toEqual({ hasCm: false, editChunks: [] });
    }
  }, 30_000);

  test("FL15, SH17: Done button returns to reading, unsaved draft shows 'You have a draft that is not saved' beside Edit, and Discard clears draft without closing editor", async () => {
    await openRead(textId);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector('[data-role="read-text"]')?.textContent?.includes("Plain text content.") === true`))).toBe(true);
    // No draft badge initially.
    expect(await page.evaluate<boolean>(`!document.body.textContent.includes("You have a draft that is not saved")`)).toBe(true);

    // Click Edit -> shell bar shows Done (not Edit), Save & Discard are inside the app.
    await clickEdit();
    expect(await page.evaluate<boolean>(`[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent.trim() === "Done")`)).toBe(true);
    expect(await page.evaluate<boolean>(`![...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);

    // Edit text and wait for debounced draft save (`Draft kept, not saved yet`).
    await replaceEditorText("Unsaved draft line.\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft kept, not saved yet"`))).toBe(true);

    // Click Done -> returns to reading mode AND shell replaces Edit with "Continue draft" (no band above text), keeping focus on it.
    await clickDone();
    expect(await page.until(`[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent?.trim() === "Continue draft") && !document.querySelector(".draft-bar")`)).toBe(true);
    await expectFocus(page, `document.activeElement?.textContent?.trim() === "Continue draft"`, { label: "Done with unsaved draft focuses Continue draft" });
    // Reading view shows the saved text (not the unsaved draft).
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector('[data-role="read-text"]')?.textContent === "Plain text content.\\n"`))).toBe(true);

    // Pressing Continue draft opens Edit mode directly with the draft intact!
    expect(await clickWhen(page, `[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].find(b => b.textContent?.trim() === "Continue draft")`)).toBe(true);
    expect(await page.until(`[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent.trim() === "Done")`)).toBe(true);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".cm-content")?.textContent?.includes("Unsaved draft line.") === true`))).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='discard']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".cm-content")?.textContent?.includes("Plain text content.") === true && document.querySelector(".status-text")?.dataset.state === "clean" && document.querySelector(".status-text")?.textContent === ""`))).toBe(true);
    // Editor is STILL open (`Done` still visible in bar!).
    expect(await page.evaluate<boolean>(`[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent.trim() === "Done")`)).toBe(true);

    // Pressing the Save button moves focus to the text on success, and to Reload latest on conflict.
    await openRead(textId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`Boolean(document.querySelector(".cm-content"))`))).toBe(true);
    await replaceEditorText("Saved focus text.\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector("[data-role='save']")?.hidden === false && document.querySelector("[data-role='save']")?.disabled === false`))).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='save']").focus(); document.querySelector("[data-role='save']").click();`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "saved" && document.querySelector(".cm-editor")?.contains(document.activeElement) === true`))).toBe(true);

    // Server changes behind the editor's back -> pressing Save meets conflict and focuses Reload latest.
    expect(
      (await req(atom, "PATCH", `/api/v1/atoms/${textId}`, { session: admin, body: { doc: { name: "plain.txt", type: "atom.file.text", text: "Server newer.\n" } } })).status,
    ).toBe(200);
    await replaceEditorText("Conflicting local edit.\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector("[data-role='save']")?.hidden === false && document.querySelector("[data-role='save']")?.disabled === false`))).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='save']").focus(); document.querySelector("[data-role='save']").click();`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector("[data-role='conflict-banner']")?.hidden === false && document.activeElement?.getAttribute("data-role") === "reload-latest"`))).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='reload-latest']").click()`);
    await evalInAppFrame(`document.querySelector("[data-role='confirm-discard']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector("[data-role='conflict-banner']")?.hidden === true`))).toBe(true);
    await clickDone();
    await req(atom, "PATCH", `/api/v1/atoms/${textId}`, { session: admin, body: { doc: { name: "plain.txt", type: "atom.file.text", text: "Plain text content.\n" } } });

    // Edit button restored, no draft notice.
    expect(await page.until(`!document.querySelector(".draft-bar") && [...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent?.trim() === "Edit")`)).toBe(true);
  }, 30_000);

  test("FL15: 300 KiB draft flushed on blur via ordinary fetch inside 1 s retiring window survives leaving and returning", async () => {
    await openRead(bigDraftId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean"`))).toBe(true);

    // Insert 300 KiB (well above the 64 KiB keepalive cap AND above the 256 KiB 2-second debounce threshold!).
    const payload = "B".repeat(300 * 1024) + "\nEND-MARKER-300K";
    await replaceEditorText(payload);

    // Immediately click Done BEFORE the 2 s debounce timer fires -> blur triggers ordinary fetch inside the 1 s retiring window!
    await clickDone();

    // Wait for retiring frame to flush and server draft to land with all 300 KiB intact.
    expect(
      await waitUntil(async () => {
        const d = await req(atom, "GET", `/api/v1/atoms/${bigDraftId}/draft`, { session: admin });
        return d.status === 200 && d.body.draft !== null && d.body.draft.text.endsWith("END-MARKER-300K") && d.body.draft.text.length === payload.length;
      }, 5000),
    ).toBe(true);

    // Reopen in Edit -> all 300 KiB is right there!
    await openRead(bigDraftId);
    expect(await page.until(`[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].some(b => b.textContent?.trim() === "Continue draft") && !document.querySelector(".draft-bar")`)).toBe(true);
    await clickWhen(page, `[...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].find(b => b.textContent?.trim() === "Continue draft")`);
    expect(
      await waitUntil(() =>
        evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft kept, not saved yet" && document.querySelector("[data-role='save']").disabled === false`),
      ),
    ).toBe(true);
    // Verify via Save that the full 300 KiB text is in the editor state (CodeMirror virtualizes offscreen DOM lines).
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "saved" && document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    const savedAtom = (await atom.kernel.get(bigDraftId))!;
    expect((savedAtom.doc.text as string).length).toBe(payload.length);
    expect((savedAtom.doc.text as string).endsWith("END-MARKER-300K")).toBe(true);
  }, 30_000);

  test("FL15: serialized PUT /draft prevents a held PUT from resurrecting a draft after Save or Discard", async () => {
    // Part A: Held PUT during Save.
    await openRead(heldPutId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean" && document.querySelector(".status-text")?.textContent === "" && document.querySelector("[data-role='save']")?.hidden === true && document.querySelector("[data-role='discard']")?.hidden === true`))).toBe(true);

    // Intercept the next `PUT /draft` inside the iframe and hold it open until released.
    await evalInAppFrame(`(() => {
      const origFetch = window.fetch.bind(window);
      window.__putStarted = false;
      window.__releasePut = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/draft") && init?.method === "PUT" && !window.__putStarted) {
          window.__putStarted = true;
          await new Promise(resolve => { window.__releasePut = resolve; });
          return origFetch(input, init);
        }
        return origFetch(input, init);
      };
    })()`);

    await replaceEditorText("edited-before-save\n");
    // Wait for the 300 ms debounce to launch the intercepted PUT /draft.
    expect(await waitUntil(() => evalInAppFrame<boolean>(`window.__putStarted === true && typeof window.__releasePut === "function"`))).toBe(true);

    // Click Save WHILE PUT /draft is still in flight -> Save must await the in-flight PUT before patching!
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    // timer-wait: confirm Save does not race ahead of the held PUT
    await Bun.sleep(100);
    expect((await atom.kernel.get(heldPutId))!.doc.text).toBe("saved-initial\n");

    // Release the held PUT -> Save proceeds, updates atom, and server draft MUST be null (never resurrected)!
    await evalInAppFrame(`window.__releasePut()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "saved" && document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    expect((await atom.kernel.get(heldPutId))!.doc.text).toBe("edited-before-save\n");
    expect((await req(atom, "GET", `/api/v1/atoms/${heldPutId}/draft`, { session: admin })).body.draft).toBeNull();

    // Part B: Held PUT during Discard.
    await evalInAppFrame(`(() => {
      window.__putStarted = false;
      window.__releasePut = null;
    })()`);
    await replaceEditorText("edited-before-discard\n");
    // Editing after Save replaces "Saved" with dirty status immediately.
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "dirty"`))).toBe(true);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`window.__putStarted === true && typeof window.__releasePut === "function"`))).toBe(true);

    // Click Discard while PUT is held -> release PUT -> Discard runs AFTER PUT completes, leaving ZERO draft!
    await evalInAppFrame(`document.querySelector("[data-role='discard']").click()`);
    // timer-wait: confirm Discard does not run DELETE /draft while PUT is held
    await Bun.sleep(100);
    await evalInAppFrame(`window.__releasePut()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean"`))).toBe(true);
    expect((await req(atom, "GET", `/api/v1/atoms/${heldPutId}/draft`, { session: admin })).body.draft).toBeNull();
  }, 30_000);

  test("FL15: Format 15 base avoids false conflicts on rename (reopen + 412 auto-retry), triggers conflict on real text change, and treats base: null as unknown", async () => {
    // 1. Open `renameBaseId`, type a draft, wait for draft save, leave to reading.
    await openRead(renameBaseId);
    await clickEdit();
    await replaceEditorText("draft-across-rename\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft kept, not saved yet"`))).toBe(true);
    await clickDone();

    // 2. Rename the atom via session PATCH (raises revision 1 -> 2, leaves `doc.sha256` identical!).
    const r1 = await req(atom, "PATCH", `/api/v1/atoms/${renameBaseId}`, {
      session: admin,
      body: { doc: { name: "rename-base-2.txt", type: "atom.file.text", text: "base-text\n" } },
    });
    expect(r1.status).toBe(200);
    expect(r1.body.revision).toBe(2);

    // 3. Reopen in Edit -> `base === doc.sha256` matches, so NO conflict banner appears!
    await openRead(renameBaseId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".cm-content")?.textContent?.includes("draft-across-rename") === true`))).toBe(true);
    expect(await evalInAppFrame<boolean>(`document.querySelector("[data-role='conflict-banner']").hidden === true`)).toBe(true);

    // 4. Rename AGAIN while the editor is ALREADY open (revision 2 -> 3, text still "base-text\n") -> Save hits 412 and auto-retries silently without showing conflict banner!
    const r2 = await req(atom, "PATCH", `/api/v1/atoms/${renameBaseId}`, {
      session: admin,
      body: { doc: { name: "rename-base-3.txt", type: "atom.file.text", text: "base-text\n" } },
    });
    expect(r2.status).toBe(200);
    expect(r2.body.revision).toBe(3);

    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "saved" && document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    expect(await evalInAppFrame<boolean>(`document.querySelector("[data-role='conflict-banner']").hidden === true`)).toBe(true);
    expect((await atom.kernel.get(renameBaseId))!.doc.text).toBe("draft-across-rename\n");
    expect((await atom.kernel.get(renameBaseId))!.name).toBe("rename-base-3.txt");

    // 5. Plant a legacy Format-14-style draft (`base: null`, `revision: 1`) while atom is at revision 2 (even with unchanged text!) -> MUST trigger FL15 conflict banner (never silently overwrite!).
    expect(
      (await req(atom, "PUT", `/api/v1/atoms/${nullBaseId}/draft`, { session: admin, body: { text: "legacy-draft\n", revision: 1, base: null } })).status,
    ).toBe(200);
    expect(
      (await req(atom, "PATCH", `/api/v1/atoms/${nullBaseId}`, { session: admin, body: { doc: { name: "null-base-renamed.txt", type: "atom.file.text", text: "rev1-text\n" } } })).status,
    ).toBe(200);

    await openRead(nullBaseId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector("[data-role='conflict-banner']")?.hidden === false`))).toBe(true);

    // Typing inside a conflicting reopened draft MUST preserve its original `(revision, base)` (never erasing the conflict!),
    // and clicking `Save` MUST NOT silently overwrite the server atom (`Save anyway` is required).
    await replaceEditorText("legacy-draft-more\n");
    expect(
      await waitUntil(async () => {
        const d = await req(atom, "GET", `/api/v1/atoms/${nullBaseId}/draft`, { session: admin });
        return d.status === 200 && d.body.draft?.text === "legacy-draft-more\n";
      }),
    ).toBe(true);
    const preservedDraft = (await req(atom, "GET", `/api/v1/atoms/${nullBaseId}/draft`, { session: admin })).body.draft;
    expect(preservedDraft.revision).toBe(1);
    expect(preservedDraft.base).toBeNull();

    // Ordinary Save is hidden and disabled while an unresolved conflict banner is shown ("Save anyway" is required).
    expect(
      await evalInAppFrame<{ hidden: boolean; disabled: boolean }>(
        `(() => { const s = document.querySelector("[data-role='save']"); return { hidden: s.hidden, disabled: s.disabled }; })()`,
      ),
    ).toEqual({ hidden: true, disabled: true });
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    // timer-wait: confirm Save does not issue a silent overwrite PATCH
    await Bun.sleep(100);
    expect((await atom.kernel.get(nullBaseId))!.doc.text).toBe("rev1-text\n");
    expect(await evalInAppFrame<boolean>(`document.querySelector("[data-role='conflict-banner']").hidden === false`)).toBe(true);

    // MK7: clicking Reload latest while dirty asks for confirmation and focuses the safe "Keep editing" button!
    await evalInAppFrame(`document.querySelector("[data-role='reload-latest']").click()`);
    expect(await evalInAppFrame<string>(`document.activeElement?.getAttribute("data-role") ?? ""`)).toBe("cancel-discard");
    await evalInAppFrame(`document.querySelector("[data-role='cancel-discard']").click()`);

    // Explicit "Save anyway" DOES overwrite and clears the draft.
    await evalInAppFrame(`document.querySelector("[data-role='save-anyway']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "saved" && document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    expect((await atom.kernel.get(nullBaseId))!.doc.text).toBe("legacy-draft-more\n");
    expect((await req(atom, "GET", `/api/v1/atoms/${nullBaseId}/draft`, { session: admin })).body.draft).toBeNull();
  }, 30_000);

  test("FL15: > 1 MiB text shows plain-language draft-too-large notice while keeping Save enabled", async () => {
    await openRead(overOneMibId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean"`))).toBe(true);

    await replaceEditorText("z".repeat(1024 * 1024 + 500));
    expect(
      await waitUntil(() =>
        evalInAppFrame<boolean>(
          `document.querySelector("[data-role='draft-banner']")?.hidden === false && document.querySelector("[data-role='draft-banner']").textContent.toLowerCase().includes("too large") && document.querySelector("[data-role='save']").disabled === false`,
        ),
      ),
    ).toBe(true);
    // No draft was saved on the server.
    expect((await req(atom, "GET", `/api/v1/atoms/${overOneMibId}/draft`, { session: admin })).body.draft).toBeNull();
  }, 30_000);

  test("UX2, UX3, UX4, UX19: phone (390x844), tablet (820x1180), and desktop (1280x800) light & dark layouts have zero overflow and compliant targets", async () => {
    // Seed a draft on `mdId` so the unsaved draft notice is audited across all 3 sizes!
    const mdAtom = (await atom.kernel.get(mdId))!;
    expect(
      (
        await req(atom, "PUT", `/api/v1/atoms/${mdId}/draft`, {
          session: admin,
          body: { text: "# Draft heading\n\nUpdated body.\n", revision: mdAtom.revision, base: mdAtom.doc.sha256 },
        })
      ).status,
    ).toBe(200);

    const viewports = [
      { label: "phone360", width: 360, height: 800, mobile: true, minFont: 17, isPhone: true, isTablet: false },
      { label: "phone", width: 390, height: 844, mobile: true, minFont: 17, isPhone: true, isTablet: false },
      { label: "tablet", width: 820, height: 1180, mobile: false, minFont: 17, isPhone: false, isTablet: true },
      { label: "desktop", width: 1280, height: 800, mobile: false, minFont: 15, isPhone: false, isTablet: false },
    ] as const;

    for (const scheme of ["light", "dark"] as const) {
      for (const vp of viewports) {
        const vpMobile = vp.isPhone || vp.isTablet;
        frameTouch = vpMobile;
        await page.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "hover", value: vpMobile ? "none" : "hover" },
            { name: "pointer", value: vpMobile ? "coarse" : "fine" },
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await resize(page, { width: vp.width, height: vp.height, mobile: vpMobile }, shellReady(vp.height));
        await page.send("Emulation.setTouchEmulationEnabled", vpMobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
        // A tablet both ways: beside Explorer's tree (a narrow frame) and opened over the list (a wide one).
        const view = vp.isTablet && scheme === "light" ? "list" : "explorer";
        expect((await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: view } })).status).toBe(200);
        await openRead(mdId);
        expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector('[data-role="preview-content"] h1')?.textContent === "Welcome"`))).toBe(true);
        expect(await untilLaidOut(page, ".atoms-bar-actions button, .phone-read-bar .button, .top-bar button")).toBe(true);
        expect(await untilFrameLaidOut(page, evalInAppFrame, '[data-role="preview-content"] p')).toBe(true);

        // Shell check: zero horizontal overflow, "Continue draft" replaces "Edit" (no DraftBar), compliant height.
        const readShell = await page.evaluate<{
          overflowX: boolean;
          hasDraftBar: boolean;
          hasContinueDraft: boolean;
          editH: number;
          bandNotePresent: boolean;
          titleText: string;
        }>(`(() => {
          const editBtn = [...document.querySelectorAll(".atoms-bar-actions button, .phone-read-bar button, .top-bar button")].find(b => b.textContent.trim() === "Continue draft");
          const titleEl = document.querySelector(".crumbs .crumb-last") ?? document.querySelector(".top-bar-title") ?? document.querySelector(".band-title");
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            hasDraftBar: !!document.querySelector(".draft-bar"),
            hasContinueDraft: !!editBtn,
            editH: editBtn ? editBtn.getBoundingClientRect().height : 0,
            bandNotePresent: !!document.querySelector(".band-note"),
            titleText: titleEl?.textContent?.trim() ?? "",
          };
        })()`);
        expect(readShell.overflowX).toBe(false);
        expect(readShell.hasDraftBar).toBe(false);
        expect(readShell.hasContinueDraft).toBe(true);
        const minControlH = vp.isPhone || vp.isTablet ? 44 : 32;
        expect(readShell.editH).toBeGreaterThanOrEqual(minControlH);
        // Verified built-in shows atom name as title and omits outside-app `.band-note`.
        expect(readShell.bandNotePresent).toBe(false);
        expect(readShell.titleText).toBe("readme.md");

        const readFrame = await evalInAppFrame<{ overflowX: boolean; bodyFont: number; bg: string; proseMaxW: number }>(`({
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          bodyFont: parseFloat(getComputedStyle(document.querySelector('[data-role="preview-content"]')).fontSize),
          bg: getComputedStyle(document.body).backgroundColor,
          proseMaxW: document.querySelector('[data-role="preview-content"] p')?.getBoundingClientRect().width ?? 0,
        })`);
        expect(readFrame.overflowX).toBe(false);
        expect(readFrame.bodyFont).toBeGreaterThanOrEqual(vp.minFont);
        expect(readFrame.proseMaxW).toBeLessThanOrEqual(681);
        if (scheme === "dark") expect(readFrame.bg).not.toBe("rgb(255, 255, 255)");

        // Switch to Edit mode and check zero overflow, Done height, single-row toolbar, LF pill hidden, and compliant control heights!
        await clickEdit();
        expect(await untilFrameLaidOut(page, evalInAppFrame, "[data-role='save']")).toBe(true);
        const editShell = await page.evaluate<{ overflowX: boolean; doneH: number }>(`(() => {
          const doneBtn = [...document.querySelectorAll(".atoms-bar-actions button, .top-bar button")].find(b => b.textContent.trim() === "Done");
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            doneH: doneBtn ? doneBtn.getBoundingClientRect().height : 0,
          };
        })()`);
        expect(editShell.overflowX).toBe(false);
        expect(editShell.doneH).toBeGreaterThanOrEqual(minControlH);

        const editFrame = await evalInAppFrame<{
          overflowX: boolean;
          toolbarH: number;
          saveH: number;
          moreH: number;
          discardH: number;
          minCtrl: number;
          cmFont: number;
          lfHidden: boolean;
          tabMinH: number;
          frameW: number;
        }>(`(() => {
          const minCtrl = matchMedia("(hover: hover) and (pointer: fine)").matches ? 32 : 44;
          const visibleTabs = [...document.querySelectorAll(".mode-tab")].filter(el => getComputedStyle(el).display !== "none");
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            toolbarH: document.querySelector(".toolbar").getBoundingClientRect().height,
            saveH: document.querySelector("[data-role='save']").getBoundingClientRect().height,
            moreH: document.querySelector("[data-role='more-menu']").getBoundingClientRect().height,
            discardH: document.querySelector("[data-role='discard']").getBoundingClientRect().height,
            minCtrl,
            cmFont: parseFloat(getComputedStyle(document.querySelector(".cm-editor")).fontSize),
            lfHidden: document.querySelector("[data-role='line-ending']").hidden === true,
            frameW: window.innerWidth,
            tabMinH: visibleTabs.length ? Math.min(...visibleTabs.map(el => el.getBoundingClientRect().height)) : minCtrl,
          };
        })()`);
        expect(editFrame.overflowX).toBe(false);
        expect(editFrame.lfHidden).toBe(true);
        expect(editFrame.cmFont).toBeGreaterThanOrEqual(vp.minFont);
        // The editor's bar goes by the width of its frame (700 px), not by the device: beside Explorer's tree a tablet has a phone's bar.
        const narrowBar = editFrame.frameW < 700;
        expect([vp.label, view, narrowBar]).toEqual([vp.label, view, vp.isPhone || (vp.isTablet && view === "explorer")]);
        if (narrowBar) {
          // Single-row phone toolbar at both 360px and 390px with >= 44px touch targets and Discard tucked inside `...` menu!
          expect(editFrame.toolbarH).toBeLessThanOrEqual(66);
          expect(editFrame.discardH).toBe(0);
          expect(editFrame.saveH).toBeGreaterThanOrEqual(44);
          expect(editFrame.moreH).toBeGreaterThanOrEqual(44);
          expect(editFrame.tabMinH).toBeGreaterThanOrEqual(44);
          // Opening `...` menu exposes Discard draft and Line endings on phone!
          await evalInAppFrame(`document.querySelector("[data-role='more-menu']").click()`);
          const menuCheck = await evalInAppFrame<{ open: boolean; hasDiscard: boolean; hasLe: boolean }>(`({
            open: document.querySelector("[data-role='more-popover']").hidden === false,
            hasDiscard: getComputedStyle(document.querySelector("[data-role='menu-discard']")).display !== "none",
            hasLe: (document.querySelector("[data-role='menu-line-ending']").textContent ?? "").includes("Unix (LF)"),
          })`);
          expect(menuCheck).toEqual({ open: true, hasDiscard: true, hasLe: true });
          await evalInAppFrame(`document.querySelector("[data-role='more-menu']").click()`);
        } else {
          expect(editFrame.saveH).toBeGreaterThanOrEqual(editFrame.minCtrl);
          expect(editFrame.moreH).toBeGreaterThanOrEqual(editFrame.minCtrl);
          expect(editFrame.discardH).toBeGreaterThanOrEqual(editFrame.minCtrl);
          expect(editFrame.tabMinH).toBeGreaterThanOrEqual(editFrame.minCtrl);
        }
      }
    }

    // Restore desktop light mode and clean up draft.
    frameTouch = false;
    await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await req(atom, "DELETE", `/api/v1/atoms/${mdId}/draft`, { session: admin });
  }, 60_000);

  test("SH17: outside app named @ext/editor still renders the .band-note trust line (never omitted without server-verified builtin: true)", async () => {
    const packed = packDeterministicTgz([
      {
        path: "package/index.js",
        content: new TextEncoder().encode(
          `export function createApp({ container }) { return { run() { container.textContent = "Outside app rendered"; return { dispose() {} }; } }; }\n`,
        ),
      },
    ]);
    expect((await req(atom, "PUT", "/api/v1/registry/@ext", { session: admin })).status).toBe(201);
    expect(
      (
        await req(atom, "PUT", `/api/v1/registry/@ext/editor/files/${packed.digest}`, {
          session: admin,
          rawBody: packed.bytes,
          headers: { "content-type": "application/gzip" },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await req(atom, "PUT", "/api/v1/registry/@ext/editor/1.0.0", {
          session: admin,
          body: { kind: "fnet.flow", doc: { app: { entry: "index.js", opens: ["atom.file.text"], asks: ["atom.get"] } }, files: { build: packed.digest } },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await req(atom, "PUT", "/api/v1/registry/@ext/editor/1.0.0/app", {
          session: admin,
          body: { app: true, opens: ["atom.file.text"], grants: ["atom.get"], current: ADMIN_PASS },
        })
      ).status,
    ).toBe(200);

    // Navigate to `textId` -> open About panel and choose "Open with…" -> `@ext/editor`!
    await page.go(`${atom.origin}/atoms/${textId}`);
    expect(await page.until(`!!document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    await page.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
    expect(await clickWhen(page, `[...document.querySelectorAll("button")].find(b => b.textContent.trim().includes("Open with"))`)).toBe(true);
    expect(await clickWhen(page, `[...document.querySelectorAll("button")].find(b => b.textContent.includes("@ext"))`)).toBe(true);
    // Consent sheet appears for outside app -> wait for the 500 ms Allow guard, then Allow!
    expect(await clickWhen(page, `[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Allow" && !b.disabled)`)).toBe(true);

    expect(await page.until(`document.querySelector(".band-note")?.textContent?.includes("avioos never asks you to sign in inside an app") === true`)).toBe(true);
    const band = await page.evaluate<{ title: string; note: string }>(`({
      title: document.querySelector(".band-title")?.textContent?.trim() ?? "",
      note: document.querySelector(".band-note")?.textContent?.trim() ?? "",
    })`);
    expect(band.title).toBe("Editor");
    expect(band.note).toContain("@ext 1.0.0");
    expect(band.note).toContain("avioos never asks you to sign in inside an app");
  }, 30_000);

  test("UX1, SH17: long folder & file names ellipsize cleanly at 390px and 360px, Back yields first, Edit/Done stays uncovered, and phone hides TabBar while editing", async () => {
    const folderRes = await req(atom, "POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: adminDirId, doc: { name: "Kitchen renovation 2027", type: "atom.folder" } },
    });
    expect(folderRes.status).toBe(201);
    const longFolderId = folderRes.body.id as Id;

    const fileRes = await req(atom, "POST", "/api/v1/atoms", {
      session: admin,
      body: {
        parent_id: longFolderId,
        doc: {
          name: "Quarterly budget and open questions.yaml",
          type: "atom.file.yaml",
          text: "quarter: Q3\nitems:\n  - cabinets\n  - lighting\n",
        },
      },
    });
    expect(fileRes.status).toBe(201);
    const longFileId = fileRes.body.id as Id;

    try {
      // Emulate a coarse-pointer phone so touch-target height assertions match real phones (UX3).
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
        ],
      });
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      // Direct link to a file opens straight into PhoneRead; Back leads directly to the parent folder ("Kitchen renovation 2027")!
      await resize(page, { width: 390, height: 844, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
      await openRead(longFileId);
      expect(await page.evaluate<string>(`document.querySelector(".top-bar .back")?.getAttribute("aria-label") ?? ""`)).toBe("Back to Kitchen renovation 2027");

      for (const width of [390, 360] as const) {
        await resize(page, { width, height: 844, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(${JSON.stringify(width >= 700 ? ".shell.wide" : ".shell.narrow")}))`);
        await page.go(`${atom.origin}/`);
        expect(await page.until(`!!document.querySelector(".home-title")`)).toBe(true);
        await page.go(`${atom.origin}/atoms/${longFolderId}`);
        expect(await clickWhen(page, `[...document.querySelectorAll("button")].find(b => b.textContent.includes("Quarterly budget and open questions.yaml"))`)).toBe(true);
        expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
        expect(await waitUntil(() => evalInAppFrame<boolean>(`(document.querySelector('[data-role="pane-tree"]')?.textContent ?? "").includes("cabinets")`))).toBe(true);
        expect(await page.evaluate<string>(`document.querySelector(".top-bar .back")?.getAttribute("aria-label") ?? ""`)).toBe(
          "Back to Kitchen renovation 2027",
        );

        const inspectTopBar = async (actionLabel: "Edit" | "Done") => {
          expect(await untilLaidOut(page, ".top-bar .top-bar-title")).toBe(true);
          return page.evaluate<{
            overflowX: boolean;
            backRect: { left: number; right: number; width: number; height: number };
            backLabelDisplay: string;
            titleRect: { left: number; right: number; width: number };
            titleOverflow: string;
            titleEllipsis: boolean;
            endRect: { left: number; right: number };
            actionRect: { left: number; right: number; width: number; height: number };
            hasTabBar: boolean;
            hasReadBar: boolean;
          }>(`(() => {
            const back = document.querySelector(".top-bar .back");
            const backLabel = document.querySelector(".top-bar .back-label");
            const title = document.querySelector(".top-bar .top-bar-title");
            const titleText = title.querySelector(":scope > bdi") ?? title;
            const end = document.querySelector(".top-bar-end");
            const action = [...document.querySelectorAll(".top-bar button, .phone-read-bar button")].find(b => b.textContent.trim() === ${JSON.stringify(actionLabel)});
            const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width, height: b.height }; };
            return {
              overflowX: document.documentElement.scrollWidth > window.innerWidth,
              backRect: r(back),
              backLabelDisplay: backLabel ? getComputedStyle(backLabel).display : "none",
              titleRect: r(title),
              titleOverflow: getComputedStyle(titleText).textOverflow,
              titleEllipsis: titleText.scrollWidth > titleText.clientWidth,
              endRect: r(end),
              actionRect: r(action),
              hasTabBar: !!document.querySelector(".tab-bar"),
              hasReadBar: !!document.querySelector(".phone-read-bar"),
            };
          })()`);
        };

        const readBar = await inspectTopBar("Edit");
        expect(readBar.overflowX).toBe(false);
        expect(readBar.backLabelDisplay).toBe("none");
        expect(readBar.backRect.width).toBeGreaterThanOrEqual(44);
        expect(readBar.backRect.height).toBeGreaterThanOrEqual(44);
        expect(readBar.titleOverflow).toBe("ellipsis");
        expect(readBar.titleEllipsis).toBe(true);
        expect(readBar.titleRect.width).toBeGreaterThan(40);
        expect(readBar.titleRect.left).toBeGreaterThanOrEqual(readBar.backRect.right - 1);
        expect(readBar.titleRect.right).toBeLessThanOrEqual(readBar.endRect.left + 1);
        expect(readBar.actionRect.height).toBeGreaterThanOrEqual(44);
        expect(readBar.hasReadBar).toBe(true);
        expect(readBar.hasTabBar).toBe(false);

        // Switch to Edit mode -> Done stays uncovered in top bar, title ellipsizes, and bottom bar hides for full writing height!
        await clickEdit();
        const editBar = await inspectTopBar("Done");
        expect(editBar.overflowX).toBe(false);
        expect(editBar.backLabelDisplay).toBe("none");
        expect(editBar.titleOverflow).toBe("ellipsis");
        expect(editBar.titleEllipsis).toBe(true);
        expect(editBar.titleRect.left).toBeGreaterThanOrEqual(editBar.backRect.right - 1);
        expect(editBar.titleRect.right).toBeLessThanOrEqual(editBar.endRect.left + 1);
        expect(editBar.actionRect.right).toBeLessThanOrEqual(width);
        expect(editBar.actionRect.height).toBeGreaterThanOrEqual(44);
        expect(editBar.hasTabBar).toBe(false);
        expect(editBar.hasReadBar).toBe(false);
      }
    } finally {
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.send("Emulation.setEmulatedMedia", { features: [] });
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 30_000);

  test("FL15: typing during slow Save keeps new text and schedules draft; Save then Done preserves text when PATCH fails or is slow", async () => {
    const slowSaveId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "slow-save.txt", type: "atom.file.text", text: "initial\n" } },
      })
    ).body.id as Id;

    // Part A: typing while PATCH is in flight must NEVER be overwritten by the older saved response.
    await openRead(slowSaveId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean"`))).toBe(true);

    await evalInAppFrame(`(() => {
      const origFetch = window.fetch.bind(window);
      window.__patchStarted = false;
      window.__releasePatch = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!url.endsWith("/draft") && init?.method === "PATCH" && !window.__patchStarted) {
          window.__patchStarted = true;
          await new Promise(resolve => { window.__releasePatch = resolve; });
          return origFetch(input, init);
        }
        return origFetch(input, init);
      };
    })()`);

    await replaceEditorText("first-save\n");
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`window.__patchStarted === true && typeof window.__releasePatch === "function"`))).toBe(true);

    // Keep typing WHILE the PATCH is in flight!
    await replaceEditorText("first-save\ntyped-during-save\n");
    await evalInAppFrame(`window.__releasePatch()`);

    // Server saved "first-save\n", editor MUST keep "typed-during-save" AND automatically draft it!
    expect(
      await waitUntil(async () => {
        const d = await req(atom, "GET", `/api/v1/atoms/${slowSaveId}/draft`, { session: admin });
        return d.status === 200 && d.body.draft?.text === "first-save\ntyped-during-save\n";
      }, 5000),
    ).toBe(true);
    expect(await evalInAppFrame<string>(`document.querySelector(".cm-content").textContent`)).toContain("typed-during-save");
    expect(await evalInAppFrame<boolean>(`document.querySelector("[data-role='save']").disabled === false`)).toBe(true);
    expect((await atom.kernel.get(slowSaveId))!.doc.text).toBe("first-save\n");

    // Part B: Save then Done immediately while PATCH is refused (412) -> pre-PATCH draft ensures zero text lost!
    const leaveSaveId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "leave-during-save.txt", type: "atom.file.text", text: "before\n" } },
      })
    ).body.id as Id;
    await openRead(leaveSaveId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean"`))).toBe(true);

    await evalInAppFrame(`(() => {
      window.__patchHeld = false;
      window.__releasePatch = null;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!url.endsWith("/draft") && init?.method === "PATCH") {
          window.__patchHeld = true;
          await new Promise(r => { window.__releasePatch = r; });
          return new Response(JSON.stringify({ error: "atom.changed" }), { status: 412, headers: { "content-type": "application/json" } });
        }
        return origFetch(input, init);
      };
    })()`);

    // Type and IMMEDIATELY click Save then Done before the 300ms debounce timer fires!
    const editFrameSrc = await page.evaluate<string>(`document.querySelector("iframe.app-frame").src`);
    await replaceEditorText("must-survive-save-then-done\n");
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`window.__patchHeld === true && typeof window.__releasePatch === "function"`))).toBe(true);
    await clickDone();
    // Release the held PATCH inside the retiring edit iframe if it is still mounted.
    const { targetInfos: postDoneTargets } = (await page.send("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; url: string }>;
    };
    const editTarget = postDoneTargets.find(t => t.type === "iframe" && t.url === editFrameSrc);
    if (editTarget) {
      const { sessionId } = (await page.send("Target.attachToTarget", { targetId: editTarget.targetId, flatten: true })) as { sessionId: string };
      try {
        await page.send("Runtime.evaluate", { expression: `window.__releasePatch()`, returnByValue: true, awaitPromise: true }, sessionId);
      } finally {
        await page.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }

    expect(
      await waitUntil(async () => {
        const d = await req(atom, "GET", `/api/v1/atoms/${leaveSaveId}/draft`, { session: admin });
        return d.status === 200 && d.body.draft?.text === "must-survive-save-then-done\n";
      }, 5000),
    ).toBe(true);
  }, 30_000);

  test("FL15: failed GET /draft shows Try again error instead of opening empty over unread draft", async () => {
    const failDraftId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "fail-draft-read.txt", type: "atom.file.text", text: "saved-on-disk\n" } },
      })
    ).body.id as Id;
    expect(
      (
        await req(atom, "PUT", `/api/v1/atoms/${failDraftId}/draft`, {
          session: admin,
          body: { text: "IMPORTANT-UNREAD-DRAFT\n", revision: 1 },
        })
      ).status,
    ).toBe(200);

    await openRead(failDraftId);
    // Inject a transient 500 on `tx.getDraft()` for `failDraftId` ONLY while opening Edit mode.
    const origReading = atom.kernel.reading.bind(atom.kernel);
    let failGetDraft = true;
    (atom.kernel as unknown as { reading: typeof atom.kernel.reading }).reading = (work =>
      origReading(tx => {
        const wrapped = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === "getDraft") {
              return (uid: Id, aid: Id, app?: string) => {
                if (failGetDraft && aid === failDraftId) {
                  return Promise.reject(new Error("simulated draft read outage"));
                }
                return target.getDraft(uid, aid, app);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        return work(wrapped);
      })) as typeof atom.kernel.reading;

    try {
      const before = await page.evaluate<string>(`document.querySelector("iframe.app-frame")?.src ?? ""`);
      expect(await clickWhen(page, `[...document.querySelectorAll(".atoms-bar-actions button, .phone-read-bar button, .top-bar button")].find(b => b.textContent.trim() === "Edit" || b.textContent.trim() === "Continue draft")`)).toBe(true);
      expect(await page.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(before)}`)).toBe(true);

      // Editor MUST refuse to open CodeMirror and MUST show error banner + Try again!
      expect(
        await waitUntil(() =>
          evalInAppFrame<boolean>(`!document.querySelector(".cm-editor") && !!document.querySelector("[data-role='retry-load']")`),
        ),
      ).toBe(true);

      // Clear outage and click Try again -> editor opens WITH the unread server draft intact!
      failGetDraft = false;
      await evalInAppFrame(`document.querySelector("[data-role='retry-load']").click()`);
      expect(
        await waitUntil(() =>
          evalInAppFrame<boolean>(`(document.querySelector(".cm-content")?.textContent ?? "").includes("IMPORTANT-UNREAD-DRAFT")`),
        ),
      ).toBe(true);
    } finally {
      failGetDraft = false;
      (atom.kernel as unknown as { reading: typeof atom.kernel.reading }).reading = origReading;
    }
  }, 30_000);

  test("FL15: failed PUT /draft stays Unsaved changes and retries automatically; undo back to saved text deletes draft; equal-text draft auto-cleans", async () => {
    const statusUndoId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "status-undo.txt", type: "atom.file.text", text: "clean-saved\n" } },
      })
    ).body.id as Id;

    await openRead(statusUndoId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean"`))).toBe(true);

    // 1. First draft PUT succeeds -> "Draft kept, not saved yet".
    await replaceEditorText("v1-draft\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft kept, not saved yet"`))).toBe(true);

    // 2. Make the NEXT PUT /draft fail with 503 ONCE, then succeed on automatic retry!
    await evalInAppFrame(`(() => {
      const origFetch = window.fetch.bind(window);
      window.__putFailsLeft = 1;
      window.__putFailedOnce = false;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/draft") && init?.method === "PUT" && window.__putFailsLeft > 0) {
          window.__putFailsLeft--;
          window.__putFailedOnce = true;
          return new Response(JSON.stringify({ error: "server.failed" }), { status: 503, headers: { "content-type": "application/json" } });
        }
        return origFetch(input, init);
      };
    })()`);

    await replaceEditorText("v2-draft-after-503\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`window.__putFailedOnce === true`))).toBe(true);
    // Status MUST say "Unsaved changes" (NOT "Draft kept, not saved yet" from older v1 PUT!).
    expect(await evalInAppFrame<string>(`document.querySelector(".status-text").textContent`)).toBe("Unsaved changes");

    // Without typing another key, the automatic retry lands v2 and updates status to "Draft kept, not saved yet"!
    expect(
      await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft kept, not saved yet"`), 9000),
    ).toBe(true);
    expect((await req(atom, "GET", `/api/v1/atoms/${statusUndoId}/draft`, { session: admin })).body.draft?.text).toBe("v2-draft-after-503\n");

    // 3. Revert / undo back to the exact saved text -> deletes the server draft in the same queue!
    await replaceEditorText("clean-saved\n");
    expect(
      await waitUntil(async () => {
        const d = await req(atom, "GET", `/api/v1/atoms/${statusUndoId}/draft`, { session: admin });
        return d.status === 200 && d.body.draft === null;
      }, 5000),
    ).toBe(true);
    expect(await evalInAppFrame<string>(`document.querySelector(".status-text").dataset.state`)).toBe("clean");
    await clickDone();
    expect(await page.until(`!document.querySelector(".app-draft-note") && !document.querySelector(".app-draft-banner")`)).toBe(true);

    // 4. Leftover draft whose text already equals the saved atom -> treated as no draft and auto-deleted on edit open!
    const currentAtom = (await atom.kernel.get(statusUndoId))!;
    expect(
      (
        await req(atom, "PUT", `/api/v1/atoms/${statusUndoId}/draft`, {
          session: admin,
          body: { text: "clean-saved\n", revision: currentAtom.revision, base: currentAtom.doc.sha256 },
        })
      ).status,
    ).toBe(200);
    await openRead(statusUndoId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.dataset.state === "clean" && document.querySelector("[data-role='save']").hidden === true`))).toBe(true);
    expect(
      await waitUntil(async () => {
        const d = await req(atom, "GET", `/api/v1/atoms/${statusUndoId}/draft`, { session: admin });
        return d.status === 200 && d.body.draft === null;
      }, 5000),
    ).toBe(true);
  }, 35_000);

  test("FL15: typing during a slow server PATCH then leaving by Done, Back, or reload preserves and rebases the draft without false conflict", async () => {
    const origTx = atom.kernel.transaction.bind(atom.kernel);
    let slowPatch = false;
    let slowPatchStarted = false;
    let releaseSlowPatch: (() => void) | null = null;
    (atom.kernel as unknown as { transaction: typeof atom.kernel.transaction }).transaction = (async (work, by) => {
      // What a request writes is by the one who asks (C3).
      if (slowPatch && by === admin.userId) {
        slowPatch = false;
        slowPatchStarted = true;
        await new Promise<void>(r => { releaseSlowPatch = r; });
      }
      return await origTx(work, by);
    }) as typeof atom.kernel.transaction;

    try {
      for (const leaveHow of ["done", "back", "reload"] as const) {
        slowPatch = false;
        slowPatchStarted = false;
        releaseSlowPatch = null;
        const id = (
          await req(atom, "POST", "/api/v1/atoms", {
            session: admin,
            body: { parent_id: adminDirId, doc: { name: `slow-${leaveHow}.txt`, type: "atom.file.text", text: "start" } },
          })
        ).body.id as Id;

        await openRead(id);
        await clickEdit();
        await replaceEditorText("start one");
        expect(await waitUntil(() => evalInAppFrame<boolean>(`!document.querySelector("[data-role='save']").disabled`))).toBe(true);
        slowPatch = true;
        await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
        expect(await waitUntil(() => Promise.resolve(slowPatchStarted))).toBe(true);
        await replaceEditorText("start one two");
        expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".cm-content")?.textContent?.includes("start one two") === true`))).toBe(true);

        if (leaveHow === "done") {
          await clickDone();
        } else if (leaveHow === "back") {
          await page.evaluate(`history.back()`);
        } else {
          await page.send("Page.reload", {});
        }
        expect(
          await waitUntil(async () => {
            const d = await atom.kernel.getDraft(admin.userId, id, "@avioos/editor");
            return d?.text === "start one two";
          }, 5_000),
        ).toBe(true);
        releaseSlowPatch!();

        // Wait for the slow server PATCH to commit and reconcile the draft.
        expect(
          await waitUntil(async () => {
            const cur = await atom.kernel.get(id);
            const d = await atom.kernel.getDraft(admin.userId, id, "@avioos/editor");
            return cur?.doc.text === "start one" && d?.text === "start one two" && d?.base === cur?.doc.sha256 && d?.revision === cur?.revision;
          }, 8_000),
        ).toBe(true);
        slowPatch = false;

        // Reopen in edit mode: MUST load `"start one two"` with ZERO false conflict banner!
        await openRead(id);
        await clickEdit();
        expect(
          await waitUntil(() =>
            evalInAppFrame<boolean>(
              `(document.querySelector(".cm-content")?.textContent ?? "") === "start one two" && document.querySelector("[data-role='conflict-banner']")?.hidden === true`,
            ),
          ),
        ).toBe(true);
      }
    } finally {
      slowPatch = false;
      (atom.kernel as unknown as { transaction: typeof atom.kernel.transaction }).transaction = origTx;
    }
  }, 45_000);

  test("FL15: immediate page reload and location.reload under 300ms after typing keep the draft", async () => {
    for (const reloadKind of ["cdp-reload", "location-reload"] as const) {
      const id = (
        await req(atom, "POST", "/api/v1/atoms", {
          session: admin,
          body: { parent_id: adminDirId, doc: { name: `fast-${reloadKind}.txt`, type: "atom.file.text", text: "start" } },
        })
      ).body.id as Id;

      await openRead(id);
      await clickEdit();
      await replaceEditorText("start quick-typed");
      // Reload immediately (< 300ms debounce window) with zero wait.
      if (reloadKind === "cdp-reload") {
        await page.send("Page.reload", {});
      } else {
        await page.evaluate(`location.reload()`);
      }

      expect(
        await waitUntil(async () => {
          const d = await atom.kernel.getDraft(admin.userId, id, "@avioos/editor");
          return d?.text === "start quick-typed";
        }, 6_000),
      ).toBe(true);
      // Let the triggered reload finish mounting the shell before the next navigation so no late Page.loadEventFired leaks across tests.
      expect(await page.until(`!!document.querySelector(".explorer-content, .phone-read-bar, .home-title, .atoms-columns, .atoms-phone-list")`)).toBe(true);
    }
  }, 30_000);

  test("FL16: Markdown tables never break inside single words or numbers on phone or split preview, and scroll within the table", async () => {
    const tableMd = [
      "# Quotes",
      "",
      "| Item | Shop | Price | Delivery | Remark |",
      "|---|---|---|---|---|",
      "| Worktop | North | 1200 | 3 weeks | oak, sealed on both sides |",
      "",
    ].join("\n");
    const tableId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "quotes-table.md", type: "atom.file.markdown", text: tableMd } },
      })
    ).body.id as Id;

    const inspectTable = `(() => {
      const table = document.querySelector(".md-preview table");
      if (!table) return null;
      const singleWordCells = ["Item", "Shop", "Price", "Delivery", "Remark", "Worktop", "North", "1200"];
      const broken = [];
      for (const cell of table.querySelectorAll("th, td")) {
        const text = (cell.textContent ?? "").trim();
        if (!singleWordCells.includes(text)) continue;
        const range = document.createRange();
        range.selectNodeContents(cell);
        const rects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
        if (rects.length > 1) broken.push({ text, lines: rects.length });
      }
      return {
        broken,
        tableScrollW: table.scrollWidth,
        tableClientW: table.clientWidth,
        docScrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      };
    })()`;

    try {
      // 1. Phone read mode at 390px: zero broken words/numbers, table scrolls inside itself, zero page overflow.
      await resize(page, { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
      await openRead(tableId);
      expect(await untilFrameLaidOut(page, evalInAppFrame, ".md-preview table")).toBe(true);
      const phoneMetrics = await evalInAppFrame<{
        broken: Array<{ text: string; lines: number }>;
        tableScrollW: number;
        tableClientW: number;
        docScrollW: number;
        innerW: number;
      }>(inspectTable);
      expect(phoneMetrics.broken).toEqual([]);
      expect(phoneMetrics.tableScrollW).toBeGreaterThan(phoneMetrics.tableClientW);
      expect(phoneMetrics.docScrollW).toBeLessThanOrEqual(phoneMetrics.innerW);

      // 2. Desktop edit split preview at 1280px: zero broken words/numbers, zero page overflow.
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
      expect(await page.until(`!!document.querySelector(".explorer-content")`)).toBe(true);
      await clickEdit();
      expect(await untilFrameLaidOut(page, evalInAppFrame, ".md-preview table")).toBe(true);
      const desktopMetrics = await evalInAppFrame<{
        broken: Array<{ text: string; lines: number }>;
        tableScrollW: number;
        tableClientW: number;
        docScrollW: number;
        innerW: number;
      }>(inspectTable);
      expect(desktopMetrics.broken).toEqual([]);
      expect(desktopMetrics.docScrollW).toBeLessThanOrEqual(desktopMetrics.innerW);
    } finally {
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 30_000);

  test("UX2, FL15: editor text size follows pointer type across frame widths above and below 700 px", async () => {
    const readFrameMetrics = async () =>
      evalInAppFrame<{
        fine: boolean;
        frameW: number;
        prose: string | null;
        cm: string | null;
        field: string | null;
      }>(`(() => {
        const px = sel => {
          const el = document.querySelector(sel);
          return el ? getComputedStyle(el).fontSize : null;
        };
        return {
          fine: matchMedia("(hover: hover) and (pointer: fine)").matches,
          frameW: window.innerWidth,
          prose: px(".md-preview"),
          cm: px(".cm-editor"),
          field: px(".md-fields .md-field-input"),
        };
      })()`);

    try {
      // 1. Fine pointer: open mdId in edit mode (shows .cm-editor, .md-fields .md-field-input, and .md-preview).
      frameTouch = false;
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "hover" },
          { name: "pointer", value: "fine" },
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800`);
      const hostFine = await page.evaluate<boolean>(`matchMedia("(hover: hover) and (pointer: fine)").matches`);
      if (process.platform === "darwin") expect(hostFine).toBe(true);
      await openRead(mdId);
      await clickEdit();
      expect(await untilFrameLaidOut(page, evalInAppFrame, ".cm-editor")).toBe(true);
      await evalInAppFrame(`document.querySelector('[data-mode="fields"], [aria-controls="md-pane-fields"]')?.click()`);
      expect(await untilFrameLaidOut(page, evalInAppFrame, ".md-fields .md-field-input")).toBe(true);

      const readProseAtCurrentWidth = async () => {
        await evalInAppFrame(`document.querySelector('[data-mode="preview"], [aria-controls="md-pane-preview"]')?.click()`);
        expect(await untilFrameLaidOut(page, evalInAppFrame, ".md-preview")).toBe(true);
        const prose = await evalInAppFrame<string | null>(`(() => { const el = document.querySelector(".md-preview"); return el ? getComputedStyle(el).fontSize : null; })()`);
        await evalInAppFrame(`document.querySelector('[data-mode="fields"], [aria-controls="md-pane-fields"]')?.click()`);
        expect(await untilFrameLaidOut(page, evalInAppFrame, ".md-fields .md-field-input")).toBe(true);
        return prose;
      };

      // Wide frame (>= 700 px) with fine pointer: only asserted where the host browser reports a fine pointer (headless Linux reports none).
      if (hostFine) {
        await page.evaluate(`(() => {
          if (document.querySelector('.atoms-info-pane')) document.querySelector('button[aria-label="Information"], button[data-live-id="atoms:info"]')?.click();
          if (document.querySelector('.explorer-tree-pane')) document.querySelector('button[aria-label="Hide folders"]')?.click();
        })()`);
        expect(await waitUntil(async () => (await readFrameMetrics()).frameW >= 700)).toBe(true);
        const fineWide = await readFrameMetrics();
        const fineWideProse = await readProseAtCurrentWidth();
        expect(fineWide.fine).toBe(true);
        expect(fineWide.frameW).toBeGreaterThanOrEqual(700);
        expect(fineWide.cm).toBe("15px");
        expect(fineWide.field).toBe("15px");
        expect(fineWideProse).toBe("15px");

        // Narrow frame (<= 550 px) at the same fine pointer: narrow desktop window (520px wide).
        await resize(page, { width: 520, height: 800, mobile: false }, `innerWidth === 520 && innerHeight === 800`);
        expect(await waitUntil(async () => (await readFrameMetrics()).frameW <= 550)).toBe(true);
        const fineNarrow = await readFrameMetrics();
        const fineNarrowProse = await readProseAtCurrentWidth();
        expect(fineNarrow.fine).toBe(true);
        expect(fineNarrow.frameW).toBeLessThanOrEqual(550);
        expect(fineNarrow.cm).toBe("15px");
        expect(fineNarrow.field).toBe("15px");
        expect(fineNarrowProse).toBe("15px");

        // Back to wide frame (>= 700 px) with fine pointer.
        await resize(page, { width: 1280, height: 800, mobile: false }, `innerWidth === 1280 && innerHeight === 800`);
        expect(await waitUntil(async () => (await readFrameMetrics()).frameW >= 700)).toBe(true);
        const fineBack = await readFrameMetrics();
        expect(fineBack.cm).toBe("15px");
        expect(fineBack.field).toBe("15px");
      }

      // 2. Coarse / touch pointer: wide tablet (>= 700 px) and narrow (<= 550 px) both stay 17px!
      frameTouch = true;
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await resize(page, { width: 1180, height: 800, mobile: true }, `innerHeight === 800 && !matchMedia("(hover: hover) and (pointer: fine)").matches`);
      expect(await waitUntil(async () => {
        const m = await readFrameMetrics();
        return !m.fine && m.frameW >= 700;
      })).toBe(true);
      const coarseWide = await readFrameMetrics();
      const coarseWideProse = await readProseAtCurrentWidth();
      expect(coarseWide.fine).toBe(false);
      expect(coarseWide.frameW).toBeGreaterThanOrEqual(700);
      expect(coarseWide.cm).toBe("17px");
      expect(coarseWide.field).toBe("17px");
      expect(coarseWideProse).toBe("17px");

      await resize(page, { width: 500, height: 800, mobile: true }, `innerHeight === 800 && innerWidth === 500`);
      expect(await waitUntil(async () => (await readFrameMetrics()).frameW <= 550)).toBe(true);
      const coarseNarrow = await readFrameMetrics();
      const coarseNarrowProse = await readProseAtCurrentWidth();
      expect(coarseNarrow.fine).toBe(false);
      expect(coarseNarrow.frameW).toBeLessThanOrEqual(550);
      expect(coarseNarrow.cm).toBe("17px");
      expect(coarseNarrow.field).toBe("17px");
      expect(coarseNarrowProse).toBe("17px");

      // Control labels stay 15px on touch at tablet (1180), 390, and 360 widths, and the toolbar fits on one line.
      const readControlsAndToolbar = async () => {
        await evalInAppFrame(`document.querySelector(".menu-btn")?.click()`);
        expect(await untilFrameLaidOut(page, evalInAppFrame, ".menu-item")).toBe(true);
        const res = await evalInAppFrame<{
          btnFont: string | null;
          tabFont: string | null;
          menuItemFont: string | null;
          toolbarOverflow: boolean;
          toolbarW: number;
          toolbarScrollW: number;
          wrapped: boolean;
        }>(`(() => {
          const px = sel => {
            const el = document.querySelector(sel);
            return el ? getComputedStyle(el).fontSize : null;
          };
          const bar = document.querySelector(".toolbar");
          const barRect = bar.getBoundingClientRect();
          const kids = [...bar.querySelectorAll(".mode-tab, .menu-btn, .btn-primary")].filter(el => el.getBoundingClientRect().width > 0);
          const midY = kids.length > 0 ? kids[0].getBoundingClientRect().top + kids[0].getBoundingClientRect().height / 2 : 0;
          const wrapped = kids.some(el => {
            const r = el.getBoundingClientRect();
            return Math.abs(r.top + r.height / 2 - midY) > 6 || r.right > barRect.right + 1;
          });
          return {
            btnFont: px(".toolbar .btn-primary"),
            tabFont: px(".toolbar .mode-tab"),
            menuItemFont: px(".menu-popover .menu-item"),
            toolbarOverflow: bar.scrollWidth > bar.clientWidth + 1,
            toolbarW: Math.round(bar.clientWidth),
            toolbarScrollW: Math.round(bar.scrollWidth),
            wrapped,
          };
        })()`);
        await evalInAppFrame(`document.querySelector(".menu-btn")?.click()`);
        return res;
      };

      for (const width of [1180, 390, 360] as const) {
        await resize(page, { width, height: 800, mobile: true }, `innerWidth === ${width} && innerHeight === 800`);
        expect(await waitUntil(async () => (await readFrameMetrics()).frameW <= width)).toBe(true);
        const m = await readControlsAndToolbar();
        expect({ width, btnFont: m.btnFont, tabFont: m.tabFont, menuItemFont: m.menuItemFont }).toEqual({
          width,
          btnFont: "15px",
          tabFont: "15px",
          menuItemFont: "15px",
        });
        if (width <= 390) {
          expect({ width, overflow: m.toolbarOverflow, wrapped: m.wrapped, scrollW: m.toolbarScrollW, clientW: m.toolbarW }).toEqual({
            width,
            overflow: false,
            wrapped: false,
            scrollW: m.toolbarW,
            clientW: m.toolbarW,
          });
        }
      }
    } finally {
      frameTouch = false;
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "hover" },
          { name: "pointer", value: "fine" },
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      }).catch(() => {});
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 45_000);

  test("UX3, UX4, UX7: drawn button, segment, menu, hover/press, danger/disabled, unified bar height and phone bar fit match the shell", async () => {
    const evalOn = async <T>(targetPage: Page, expression: string, withTouch: boolean): Promise<T> => {
      const shownSrc = await targetPage.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
      if (!shownSrc) throw new Error("No shown iframe.app-frame");
      const { targetInfos } = (await targetPage.send("Target.getTargets")) as {
        targetInfos: Array<{ targetId: string; type: string; url: string }>;
      };
      const target = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
      if (target) {
        const { sessionId } = (await targetPage.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string };
        try {
          if (withTouch) await targetPage.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
          const res = (await targetPage.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)) as {
            result?: { value: T };
            exceptionDetails?: { text: string; exception?: { description?: string } };
          };
          if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
          return res.result!.value;
        } finally {
          await targetPage.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        }
      }
      const tree = (await targetPage.send("Page.getFrameTree")) as {
        frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
      };
      const frame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
      if (!frame) throw new Error("No iframe found");
      const world = (await targetPage.send("Page.createIsolatedWorld", { frameId: frame.frame.id, worldName: "probe", grantUniveralAccess: false })) as {
        executionContextId: number;
      };
      const res = (await targetPage.send("Runtime.evaluate", { contextId: world.executionContextId, expression, returnByValue: true, awaitPromise: true })) as {
        result?: { value: T };
        exceptionDetails?: { text: string; exception?: { description?: string } };
      };
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      return res.result!.value;
    };

    const shellProbeOn = (targetPage: Page, cScheme: string) =>
      targetPage.evaluate<{
        paneBg: string;
        line: string;
        segmentOn: string;
        raised: string;
        accent: string;
        btnRadius: string;
        btnFill: string;
        menuShadow: string;
        ink: string;
        btnDanger: string;
        danger: string;
        disabled: string;
        barBorderBottom: string;
        barH: number;
        scheme: string;
      }>(`(() => {
        const probe = (prop, v) => {
          const e = document.createElement("span");
          e.style[prop] = v;
          document.body.append(e);
          const out = getComputedStyle(e)[prop];
          e.remove();
          return out;
        };
        const bar = document.querySelector(".top-bar");
        return {
          paneBg: probe("backgroundColor", "var(--pane)"),
          line: probe("borderBottomColor", "var(--line)"),
          segmentOn: probe("backgroundColor", "var(--segment-on)"),
          raised: probe("backgroundColor", "var(--raised)"),
          accent: probe("backgroundColor", "var(--accent)"),
          btnRadius: probe("borderRadius", "var(--radius-control)"),
          btnFill: probe("backgroundColor", "var(--btn-fill)"),
          menuShadow: probe("boxShadow", "var(--shadow-menu)"),
          ink: probe("color", "var(--ink)"),
          btnDanger: probe("backgroundColor", "var(--btn-danger)"),
          danger: probe("color", "var(--danger)"),
          disabled: probe("opacity", "var(--disabled)"),
          barBorderBottom: getComputedStyle(bar).borderBottomColor,
          barH: Math.round(bar.getBoundingClientRect().height),
          scheme: ${JSON.stringify(cScheme)},
        };
      })()`);

    const openReadOn = async (targetPage: Page, atomId: Id): Promise<void> => {
      const targetPath = `/atoms/${atomId}`;
      if ((await targetPage.evaluate<string>(`location.pathname`)) === targetPath) {
        await targetPage.go(`${atom.origin}/`);
        expect(await targetPage.until(`!!document.querySelector(".home-title")`)).toBe(true);
      }
      await targetPage.go(`${atom.origin}${targetPath}`);
      expect(await targetPage.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
    };

    const clickEditOn = async (targetPage: Page, withTouch: boolean): Promise<void> => {
      const before = await targetPage.evaluate<string>(`document.querySelector("iframe.app-frame")?.src ?? ""`);
      expect(await clickWhen(targetPage, `[...document.querySelectorAll(".atoms-bar-actions button, .phone-read-bar button, .top-bar button")].find(b => b.textContent.trim() === "Edit" || b.textContent.trim() === "Continue draft")`)).toBe(true);
      expect(await targetPage.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(before)}`)).toBe(true);
      expect(await waitUntil(() => evalOn<boolean>(targetPage, `!!document.querySelector(".cm-content") && !!document.querySelector("[data-role='save']")`, withTouch))).toBe(true);
    };

    const checkCase = async (
      targetPage: Page,
      c: { label: string; width: number; height: number; touch: boolean; scheme: "light" | "dark"; barBtnH: number; otherBtnH: number; segH: number; menuH: number; barFont: string; otherFont: string },
    ) => {
      const evalIn = <T>(expr: string) => evalOn<T>(targetPage, expr, c.touch);
      if (targetPage === page) {
        frameTouch = c.touch;
        await targetPage.send("Emulation.setTouchEmulationEnabled", c.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
      }
      await targetPage.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: c.touch ? "none" : "hover" },
          { name: "pointer", value: c.touch ? "coarse" : "fine" },
          { name: "prefers-color-scheme", value: c.scheme },
        ],
      });
      await resize(targetPage, { width: c.width, height: c.height, mobile: c.touch }, shellReady(c.height));
      const shell = await shellProbeOn(targetPage, c.scheme);
      expect(await waitUntil(() => evalIn<boolean>(`(() => {
        if (!matchMedia("(prefers-color-scheme: ${c.scheme})").matches) return false;
        if (${c.touch ? "" : "!"}matchMedia("(hover: hover) and (pointer: fine)").matches) return false;
        return getComputedStyle(document.querySelector(".btn-primary")).backgroundColor === ${JSON.stringify(shell.accent)};
      })()`))).toBe(true);

      // Open menu so popover and item styles are measured live.
      await evalIn(`document.querySelector(".menu-btn")?.click()`);
      expect(await untilFrameLaidOut(targetPage, evalIn, ".menu-popover .menu-item")).toBe(true);

      const drawn = await evalIn<{
        btnBorder: string;
        btnRadius: string;
        btnWeight: string;
        btnBg: string;
        btnColor: string;
        btnH: number;
        btnFont: string;
        dotsSvg: boolean;
        primBg: string;
        primColor: string;
        primH: number;
        primFont: string;
        plainRadius: string;
        plainBg: string;
        otherBtnH: number;
        otherBtnFont: string;
        dangerBg: string;
        dangerColor: string;
        disabledOpacity: string;
        tabTrackBorder: string;
        tabTrackRadius: string;
        activeTabBg: string;
        activeTabShadow: string;
        activeTabH: number;
        activeTabFont: string;
        menuBg: string;
        menuRadius: string;
        menuShadow: string;
        menuItemH: number;
        menuItemRadius: string;
        menuItemFont: string;
        toolbarBg: string;
        toolbarBorderBottom: string;
        toolbarH: number;
        paneVar: string;
        borderVar: string;
      }>(`(() => {
        const cs = s => getComputedStyle(document.querySelector(s));
        const probe = (prop, v) => { const e = document.createElement("span"); e.style[prop] = v; document.body.append(e); const c = getComputedStyle(e)[prop]; e.remove(); return c; };
        const btnEl = document.querySelector(".menu-btn");
        const btn = getComputedStyle(btnEl);
        const primEl = document.querySelector(".btn-primary");
        const prim = getComputedStyle(primEl);
        const track = cs(".mode-tabs");
        const activeTabEl = document.querySelector('.mode-tab[aria-selected="true"]');
        const activeTab = getComputedStyle(activeTabEl);
        const menu = cs(".menu-popover");
        const itemEl = document.querySelector(".menu-popover .menu-item");
        const item = getComputedStyle(itemEl);
        const barEl = document.querySelector(".toolbar");
        const bar = getComputedStyle(barEl);

        // Probe non-toolbar buttons (.btn, .btn-danger, disabled .btn) inside .workspace.
        const holder = document.createElement("div");
        const plain = document.createElement("button");
        plain.className = "btn";
        plain.textContent = "Reload";
        const danger = document.createElement("button");
        danger.className = "btn btn-danger";
        danger.textContent = "Discard";
        const off = document.createElement("button");
        off.className = "btn";
        off.textContent = "Disabled";
        off.disabled = true;
        holder.append(plain, danger, off);
        document.querySelector(".app-root").append(holder);
        const plainRadius = getComputedStyle(plain).borderRadius;
        const plainBg = getComputedStyle(plain).backgroundColor;
        const otherBtnH = Math.round(plain.getBoundingClientRect().height);
        const otherBtnFont = getComputedStyle(plain).fontSize;
        const dangerBg = getComputedStyle(danger).backgroundColor;
        const dangerColor = getComputedStyle(danger).color;
        const disabledOpacity = getComputedStyle(off).opacity;
        holder.remove();

        return {
          btnBorder: btn.borderTopWidth,
          btnRadius: btn.borderRadius,
          btnWeight: btn.fontWeight,
          btnBg: btn.backgroundColor,
          btnColor: btn.color,
          btnH: Math.round(btnEl.getBoundingClientRect().height),
          btnFont: btn.fontSize,
          dotsSvg: btnEl.querySelector("svg path")?.getAttribute("d") === "M6 12h.01M12 12h.01M18 12h.01",
          primBg: prim.backgroundColor,
          primColor: prim.color,
          primH: Math.round(primEl.getBoundingClientRect().height),
          primFont: prim.fontSize,
          plainRadius,
          plainBg,
          otherBtnH,
          otherBtnFont,
          dangerBg,
          dangerColor,
          disabledOpacity,
          tabTrackBorder: track.borderTopWidth,
          tabTrackRadius: track.borderRadius,
          activeTabBg: activeTab.backgroundColor,
          activeTabShadow: activeTab.boxShadow,
          activeTabH: Math.round(activeTabEl.getBoundingClientRect().height),
          activeTabFont: activeTab.fontSize,
          menuBg: menu.backgroundColor,
          menuRadius: menu.borderRadius,
          menuShadow: menu.boxShadow,
          menuItemH: Math.round(itemEl.getBoundingClientRect().height),
          menuItemRadius: item.borderRadius,
          menuItemFont: item.fontSize,
          toolbarBg: bar.backgroundColor,
          toolbarBorderBottom: bar.borderBottomColor,
          toolbarH: Math.round(barEl.getBoundingClientRect().height),
          paneVar: probe("backgroundColor", "var(--bg)"),
          borderVar: probe("borderBottomColor", "var(--border)"),
        };
      })()`);
      await evalIn(`document.querySelector(".menu-btn")?.click()`);

      expect([c.label, drawn.btnBorder, drawn.btnRadius, drawn.btnWeight, drawn.dotsSvg]).toEqual([c.label, "0px", "6px", "500", true]);
      expect([c.label, drawn.btnBg, drawn.btnColor]).toEqual([c.label, "rgba(0, 0, 0, 0)", shell.ink]);
      expect([c.label, drawn.btnH, drawn.primH, drawn.otherBtnH, drawn.activeTabH, drawn.menuItemH]).toEqual([
        c.label,
        c.barBtnH,
        c.barBtnH,
        c.otherBtnH,
        c.segH,
        c.menuH,
      ]);
      expect([c.label, drawn.primFont, drawn.otherBtnFont, drawn.activeTabFont, drawn.menuItemFont]).toEqual([
        c.label,
        c.barFont,
        c.otherFont,
        c.barFont,
        c.barFont,
      ]);
      expect([c.label, drawn.plainRadius, drawn.plainBg]).toEqual([c.label, shell.btnRadius, shell.btnFill]);
      expect([c.label, drawn.primBg, drawn.primColor]).toEqual([c.label, shell.accent, "rgb(255, 255, 255)"]);
      expect([c.label, drawn.dangerBg, drawn.dangerColor, drawn.disabledOpacity]).toEqual([c.label, shell.btnDanger, shell.danger, shell.disabled]);
      expect([c.label, drawn.tabTrackBorder, drawn.tabTrackRadius]).toEqual([c.label, "0px", "6px"]);
      expect([c.label, drawn.activeTabBg]).toEqual([c.label, shell.segmentOn]);
      expect(drawn.activeTabShadow).not.toBe("none");
      expect([c.label, drawn.menuBg, drawn.menuRadius, drawn.menuItemRadius]).toEqual([c.label, shell.raised, "8px", "0px"]);
      expect([c.label, drawn.menuShadow]).toEqual([c.label, shell.menuShadow]);
      expect([c.label, drawn.toolbarBg, drawn.toolbarBorderBottom]).toEqual([c.label, shell.paneBg, shell.barBorderBottom]);
      expect([c.label, drawn.paneVar, drawn.borderVar]).toEqual([c.label, shell.paneBg, shell.line]);
      if (c.touch) {
        expect([c.label, drawn.toolbarH]).toEqual([c.label, shell.barH]);
      }

      // Desktop: real mouse hover and press on Save (.btn-primary), plain (.btn), and danger (.btn-danger) must yield three distinct fills (:active after :hover).
      if (!c.touch) {
        const shownSrc = await targetPage.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
        const { targetInfos } = (await targetPage.send("Target.getTargets")) as {
          targetInfos: Array<{ targetId: string; type: string; url: string }>;
        };
        const oopif = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
        const sid = oopif
          ? ((await targetPage.send("Target.attachToTarget", { targetId: oopif.targetId, flatten: true })) as { sessionId: string }).sessionId
          : undefined;
        try {
          if (sid) {
            await targetPage.send("Emulation.setEmulatedMedia", {
              features: [
                { name: "hover", value: "hover" },
                { name: "pointer", value: "fine" },
                { name: "prefers-color-scheme", value: c.scheme },
              ],
            }, sid);
          }
          const pt = await targetPage.evaluate<{ x: number; y: number } | null>(`(() => {
            const ifr = document.querySelector("iframe.app-frame");
            if (!ifr) return null;
            const r = ifr.getBoundingClientRect();
            return { x: r.left, y: r.top };
          })()`);
          await evalIn(`(() => {
            const holder = document.createElement("div");
            holder.id = "hover-probes";
            holder.style.cssText = "position:fixed;top:8px;left:8px;z-index:99;display:flex;gap:8px;";
            const plain = document.createElement("button");
            plain.type = "button";
            plain.className = "btn";
            plain.dataset.hoverProbe = "plain";
            plain.textContent = "Plain";
            const danger = document.createElement("button");
            danger.type = "button";
            danger.className = "btn btn-danger";
            danger.dataset.hoverProbe = "danger";
            danger.textContent = "Danger";
            holder.append(plain, danger);
            document.querySelector(".app-root").append(holder);
          })()`);
          const sendIn = (method: string, params: Record<string, unknown>) =>
            sid ? targetPage.send(method, params, sid) : targetPage.send(method, params);
          try {
            for (const sel of [".btn-primary", '[data-hover-probe="plain"]', '[data-hover-probe="danger"]']) {
              await sendIn("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
              const inner = await waitForButtonState(evalIn, sel, "rest", c.label);
              const mx = sid ? inner.x : pt!.x + inner.x;
              const my = sid ? inner.y : pt!.y + inner.y;
              await sendIn("Input.dispatchMouseEvent", { type: "mouseMoved", x: mx, y: my });
              const hover = await waitForButtonState(evalIn, sel, "hover", c.label);
              await sendIn("Input.dispatchMouseEvent", { type: "mousePressed", x: mx, y: my, button: "left", clickCount: 1 });
              const active = await waitForButtonState(evalIn, sel, "active", c.label);
              // Move off before releasing so clicking Save does not save and disable the button.
              await sendIn("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
              await sendIn("Input.dispatchMouseEvent", { type: "mouseReleased", x: 1, y: 1, button: "left", clickCount: 1 });
              expect(hover.bg, `${c.label} ${sel} hover != rest`).not.toBe(inner.bg);
              expect(active.bg, `${c.label} ${sel} active != hover`).not.toBe(hover.bg);
              expect(active.bg, `${c.label} ${sel} active != rest`).not.toBe(inner.bg);
            }
          } finally {
            await evalIn(`document.getElementById("hover-probes")?.remove()`).catch(() => {});
          }
        } finally {
          if (sid) await targetPage.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
        }
      }
    };

    const deskPage = await openChrome(chrome!, { finePointer: true });
    try {
      await openRead(mdId);
      await clickEdit();
      expect(await untilFrameLaidOut(page, evalInAppFrame, ".menu-btn")).toBe(true);
      await replaceEditorText("# Heading\n\nEdited look.");
      expect(await untilFrameLaidOut(page, evalInAppFrame, "[data-role='save']")).toBe(true);

      // Touch phone cases on the touch-capable page.
      for (const c of [
        { label: "phone-light", width: 390, height: 844, touch: true, scheme: "light" as const, barBtnH: 44, otherBtnH: 44, segH: 44, menuH: 44, barFont: "15px", otherFont: "15px" },
        { label: "phone-dark", width: 390, height: 844, touch: true, scheme: "dark" as const, barBtnH: 44, otherBtnH: 44, segH: 44, menuH: 44, barFont: "15px", otherFont: "15px" },
      ]) {
        await checkCase(page, c);
      }

      // Touch phone Markdown toolbar fit at 390, 375, and 360: segment ends before More, zero overlap, Save unsqueezed.
      frameTouch = true;
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
          { name: "prefers-color-scheme", value: "light" },
        ],
      });
      for (const width of [390, 375, 360, 320] as const) {
        await resize(page, { width, height: 800, mobile: true }, shellReady(800));
        expect(await waitUntil(() => evalInAppFrame<boolean>(`!matchMedia("(hover: hover) and (pointer: fine)").matches && window.innerWidth <= ${width}`))).toBe(true);
        const fit = await evalInAppFrame<{
          tabsRight: number;
          moreLeft: number;
          overlaps: boolean;
          saveSqueezed: boolean;
          barH: number;
          padLeft: number;
          padRight: number;
        }>(`(() => {
          const bar = document.querySelector(".toolbar");
          const barCs = getComputedStyle(bar);
          const tabs = document.querySelector(".mode-tabs").getBoundingClientRect();
          const more = document.querySelector(".menu-btn").getBoundingClientRect();
          const save = document.querySelector(".btn-primary");
          const saveR = save.getBoundingClientRect();
          const els = [...document.querySelectorAll(".mode-tabs, .menu-btn, .btn-primary")].map(el => el.getBoundingClientRect());
          let overlaps = false;
          for (let i = 0; i < els.length; i++) {
            for (let j = i + 1; j < els.length; j++) {
              const a = els[i], b = els[j];
              if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) overlaps = true;
            }
          }
          const range = document.createRange();
          range.selectNodeContents(save);
          const textW = range.getBoundingClientRect().width;
          const pad = parseFloat(getComputedStyle(save).paddingLeft) + parseFloat(getComputedStyle(save).paddingRight);
          return {
            tabsRight: Math.round(tabs.right),
            moreLeft: Math.round(more.left),
            overlaps,
            saveSqueezed: saveR.width + 1 < textW + pad,
            barH: Math.round(bar.getBoundingClientRect().height),
            padLeft: Math.round(parseFloat(barCs.paddingLeft)),
            padRight: Math.round(parseFloat(barCs.paddingRight)),
          };
        })()`);
        if (width === 360) {
          const shellPad = await page.evaluate<{ pl: number; pr: number }>(`(() => {
            const cs = getComputedStyle(document.querySelector(".top-bar"));
            return { pl: Math.round(parseFloat(cs.paddingLeft)), pr: Math.round(parseFloat(cs.paddingRight)) };
          })()`);
          expect([fit.padLeft, fit.padRight]).toEqual([shellPad.pl, shellPad.pr]);
        }
        expect({ width, fit }).toEqual({
          width,
          fit: {
            tabsRight: fit.tabsRight,
            moreLeft: fit.moreLeft,
            overlaps: false,
            saveSqueezed: false,
            barH: fit.barH,
            padLeft: fit.padLeft,
            padRight: fit.padRight,
          },
        });
        expect(fit.tabsRight, `${width} tabsRight <= moreLeft`).toBeLessThanOrEqual(fit.moreLeft);
      }

      // Desktop fine-pointer cases and unified bar height run on their own fine-pointer page so headless
      // Linux also satisfies `(hover: hover) and (pointer: fine)` without calling setTouchEmulationEnabled.
      await resize(deskPage, { width: 1440, height: 900, mobile: false }, shellReady(900));
      await deskPage.go(`${atom.origin}/`);
      expect(await deskPage.until(`!!document.querySelector(".sign-in")`)).toBe(true);
      await showPasswordSignIn(deskPage);
      await deskPage.evaluate(`(() => {
        const inputs = [...document.querySelectorAll(".sign-in input")];
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set(inputs[0], "admin@atom.test");
        set(inputs[1], ${JSON.stringify(ADMIN_PASS)});
      })()`);
      expect(await deskPage.press("Sign in")).toBe(true);
      expect(await deskPage.until(`!!document.querySelector(".home-title")`)).toBe(true);

      await openReadOn(deskPage, mdId);
      await clickEditOn(deskPage, false);
      await deskPage.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
      await evalOn(deskPage, `(() => {
        const content = document.querySelector(".cm-content");
        content.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(content);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand("insertText", false, "# Heading\\n\\nEdited look.");
      })()`, false);
      expect(await untilFrameLaidOut(deskPage, expr => evalOn(deskPage, expr, false), "[data-role='save']")).toBe(true);
      for (const c of [
        { label: "desktop-light", width: 1440, height: 900, touch: false, scheme: "light" as const, barBtnH: 32, otherBtnH: 36, segH: 32, menuH: 30, barFont: "14px", otherFont: "15px" },
        { label: "desktop-dark", width: 1440, height: 900, touch: false, scheme: "dark" as const, barBtnH: 32, otherBtnH: 36, segH: 32, menuH: 30, barFont: "14px", otherFont: "15px" },
      ]) {
        await checkCase(deskPage, c);
      }

      // Discard temporary Markdown draft cleanly.
      await req(atom, "DELETE", `/api/v1/atoms/${mdId}/draft`, { session: admin });

      // Unified bar height across Markdown, JSON, YAML, and plain text (53 px on fine pointer).
      await deskPage.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "hover" },
          { name: "pointer", value: "fine" },
          { name: "prefers-color-scheme", value: "light" },
        ],
      });
      await resize(deskPage, { width: 1440, height: 900, mobile: false }, shellReady(900));
      const barHeights: Record<string, number> = {};
      for (const [kind, id] of [["markdown", mdId], ["json", jsonId], ["yaml", yamlId], ["text", textId]] as const) {
        await openReadOn(deskPage, id);
        await clickEditOn(deskPage, false);
        expect(await untilFrameLaidOut(deskPage, expr => evalOn(deskPage, expr, false), ".toolbar")).toBe(true);
        barHeights[kind] = await evalOn<number>(deskPage, `Math.round(document.querySelector(".toolbar").getBoundingClientRect().height)`, false);
      }
      expect(barHeights).toEqual({ markdown: 53, json: 53, yaml: 53, text: 53 });
    } finally {
      await deskPage.close();
      frameTouch = false;
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "hover" },
          { name: "pointer", value: "fine" },
          { name: "prefers-color-scheme", value: "light" },
        ],
      }).catch(() => {});
      await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    }
  }, 90_000);
});

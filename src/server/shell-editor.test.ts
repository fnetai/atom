// FL15, FL16, SH17, UX2, UX3, UX4, UX19 (#297 Part 4): real-Chrome E2E tests for `@avioos/editor`
// and per-user Drafts — zero-CodeMirror read mode across Markdown/JSON/YAML/text, shell `Done`
// button & `"You have a draft that is not saved"` badge, 300 KiB blur draft flush inside the 1 s
// retiring window, serialized held-PUT protection against Save/Discard resurrection, Format 15
// `base` conflict detection & silent 412 auto-retry on rename, `base: null` fail-closed conflict,
// `> 1 MiB` plain-language draft notice, and 3-viewport (phone/tablet/desktop) light & dark checks.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { digestOf, guardOf } from "./secrets";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, openChrome, requireChromeInCi, showPasswordSignIn, type Page } from "./testing/chrome";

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
  opts: { session?: Session; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, ...(opts.headers ?? {}) };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") headers["x-atom-guard"] = opts.session.guard;
    if (!headers.origin) headers.origin = atom.origin;
  }
  let payload: string | undefined;
  if (opts.body !== undefined) {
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
    atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, {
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
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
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
    expect(await page.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim().startsWith("Open in Editor"))`)).toBe(true);
    expect(await page.press("Open in Editor")).toBe(true);
    expect(await page.until(`!!document.querySelector("iframe.app-frame")`)).toBe(true);
  }

  async function clickEdit(): Promise<void> {
    const before = await page.evaluate<string>(`document.querySelector("iframe.app-frame")?.src ?? ""`);
    expect(await page.until(`[...document.querySelectorAll(".top-bar button")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);
    expect(await page.press("Edit")).toBe(true);
    expect(await page.until(`document.querySelector("iframe.app-frame")?.src && document.querySelector("iframe.app-frame").src !== ${JSON.stringify(before)}`)).toBe(true);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`!!document.querySelector(".cm-content") && !!document.querySelector("[data-role='save']")`))).toBe(true);
  }

  async function clickDone(): Promise<void> {
    const before = await page.evaluate<string>(`document.querySelector("iframe.app-frame")?.src ?? ""`);
    expect(await page.until(`[...document.querySelectorAll(".top-bar button")].some(b => b.textContent.trim() === "Done")`)).toBe(true);
    await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll(".top-bar button")].find(b => b.textContent.trim() === "Done");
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

    // Click Edit -> shell top bar shows Done (not Edit), Save & Discard are inside the app.
    await clickEdit();
    expect(await page.evaluate<boolean>(`[...document.querySelectorAll(".top-bar button")].some(b => b.textContent.trim() === "Done")`)).toBe(true);
    expect(await page.evaluate<boolean>(`![...document.querySelectorAll(".top-bar button")].some(b => b.textContent.trim() === "Edit")`)).toBe(true);

    // Edit text and wait for debounced draft save (`Draft saved`).
    await replaceEditorText("Unsaved draft line.\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft saved"`))).toBe(true);

    // Click Done -> returns to reading mode AND shell shows "You have a draft that is not saved" beside Edit!
    await clickDone();
    expect(await page.until(`document.querySelector(".app-draft-note")?.textContent === "You have a draft that is not saved"`)).toBe(true);
    // Reading view shows the saved text (not the unsaved draft).
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector('[data-role="read-text"]')?.textContent === "Plain text content.\\n"`))).toBe(true);

    // Click Edit again -> draft loads intact; click Discard -> clears draft, keeps editor open on saved text!
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".cm-content")?.textContent?.includes("Unsaved draft line.") === true`))).toBe(true);
    await evalInAppFrame(`document.querySelector("[data-role='discard']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".cm-content")?.textContent?.includes("Plain text content.") === true && document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    // Editor is STILL open (`Done` still visible in top bar!).
    expect(await page.evaluate<boolean>(`[...document.querySelectorAll(".top-bar button")].some(b => b.textContent.trim() === "Done")`)).toBe(true);

    // Click Done -> draft notice is GONE!
    await clickDone();
    expect(await page.until(`!document.querySelector(".app-draft-note")`)).toBe(true);
  }, 30_000);

  test("FL15: 300 KiB draft flushed on blur via ordinary fetch inside 1 s retiring window survives leaving and returning", async () => {
    await openRead(bigDraftId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);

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
    expect(await page.until(`document.querySelector(".app-draft-note")?.textContent === "You have a draft that is not saved"`)).toBe(true);
    await clickEdit();
    expect(
      await waitUntil(() =>
        evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft saved" && document.querySelector("[data-role='save']").disabled === false`),
      ),
    ).toBe(true);
    // Verify via Save that the full 300 KiB text is in the editor state (CodeMirror virtualizes offscreen DOM lines).
    await evalInAppFrame(`document.querySelector("[data-role='save']").click()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    const savedAtom = (await atom.kernel.get(bigDraftId))!;
    expect((savedAtom.doc.text as string).length).toBe(payload.length);
    expect((savedAtom.doc.text as string).endsWith("END-MARKER-300K")).toBe(true);
  }, 30_000);

  test("FL15: serialized PUT /draft prevents a held PUT from resurrecting a draft after Save or Discard", async () => {
    // Part A: Held PUT during Save.
    await openRead(heldPutId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);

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
    // timer-wait: confirm Save waits for the held PUT rather than racing ahead
    await Bun.sleep(100);
    expect((await atom.kernel.get(heldPutId))!.doc.text).toBe("saved-initial\n");

    // Release the held PUT -> Save proceeds, updates atom, and server draft MUST be null (never resurrected)!
    await evalInAppFrame(`window.__releasePut()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    expect((await atom.kernel.get(heldPutId))!.doc.text).toBe("edited-before-save\n");
    expect((await req(atom, "GET", `/api/v1/atoms/${heldPutId}/draft`, { session: admin })).body.draft).toBeNull();

    // Part B: Held PUT during Discard.
    await evalInAppFrame(`(() => {
      window.__putStarted = false;
      window.__releasePut = null;
    })()`);
    await replaceEditorText("edited-before-discard\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`window.__putStarted === true && typeof window.__releasePut === "function"`))).toBe(true);

    // Click Discard while PUT is held -> release PUT -> Discard runs AFTER PUT completes, leaving ZERO draft!
    await evalInAppFrame(`document.querySelector("[data-role='discard']").click()`);
    // timer-wait: confirm Discard awaits the held PUT before running DELETE /draft
    await Bun.sleep(100);
    await evalInAppFrame(`window.__releasePut()`);
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
    expect((await req(atom, "GET", `/api/v1/atoms/${heldPutId}/draft`, { session: admin })).body.draft).toBeNull();
  }, 30_000);

  test("FL15: Format 15 base avoids false conflicts on rename (reopen + 412 auto-retry), triggers conflict on real text change, and treats base: null as unknown", async () => {
    // 1. Open `renameBaseId`, type a draft, wait for draft save, leave to reading.
    await openRead(renameBaseId);
    await clickEdit();
    await replaceEditorText("draft-across-rename\n");
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Draft saved"`))).toBe(true);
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
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);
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
  }, 30_000);

  test("FL15: > 1 MiB text shows plain-language draft-too-large notice while keeping Save enabled", async () => {
    await openRead(overOneMibId);
    await clickEdit();
    expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector(".status-text")?.textContent === "Saved"`))).toBe(true);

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
      { label: "phone", width: 390, height: 844, mobile: true, minFont: 17 },
      { label: "tablet", width: 820, height: 1180, mobile: false, minFont: 15 },
      { label: "desktop", width: 1280, height: 800, mobile: false, minFont: 15 },
    ] as const;

    for (const scheme of ["light", "dark"] as const) {
      await page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: scheme },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      for (const vp of viewports) {
        await page.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
        await openRead(mdId);
        expect(await waitUntil(() => evalInAppFrame<boolean>(`document.querySelector('[data-role="preview-content"] h1')?.textContent === "Welcome"`))).toBe(true);

        // Shell check: zero horizontal overflow, draft notice visible in right slot (banner on phone, inline note on tablet/desktop), Edit >= 44px.
        const readShell = await page.evaluate<{
          overflowX: boolean;
          draftText: string;
          editH: number;
        }>(`(() => {
          const note = document.querySelector(".app-draft-note") ?? document.querySelector(".app-draft-banner");
          const editBtn = [...document.querySelectorAll(".top-bar button")].find(b => b.textContent.trim() === "Edit");
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            draftText: note?.textContent?.trim() ?? "",
            editH: editBtn ? editBtn.getBoundingClientRect().height : 0,
          };
        })()`);
        expect(readShell.overflowX).toBe(false);
        expect(readShell.draftText).toBe("You have a draft that is not saved");
        expect(readShell.editH).toBeGreaterThanOrEqual(44);

        const readFrame = await evalInAppFrame<{ overflowX: boolean; bodyFont: number; bg: string }>(`({
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          bodyFont: parseFloat(getComputedStyle(document.querySelector('[data-role="preview-content"]')).fontSize),
          bg: getComputedStyle(document.body).backgroundColor,
        })`);
        expect(readFrame.overflowX).toBe(false);
        expect(readFrame.bodyFont).toBeGreaterThanOrEqual(vp.minFont);
        if (scheme === "dark") expect(readFrame.bg).not.toBe("rgb(255, 255, 255)");

        // Switch to Edit mode and check zero overflow, Done >= 44px, Save/Discard >= 44px, CM6 font size!
        await clickEdit();
        const editShell = await page.evaluate<{ overflowX: boolean; doneH: number }>(`(() => {
          const doneBtn = [...document.querySelectorAll(".top-bar button")].find(b => b.textContent.trim() === "Done");
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth,
            doneH: doneBtn ? doneBtn.getBoundingClientRect().height : 0,
          };
        })()`);
        expect(editShell.overflowX).toBe(false);
        expect(editShell.doneH).toBeGreaterThanOrEqual(44);

        const editFrame = await evalInAppFrame<{ overflowX: boolean; saveH: number; discardH: number; cmFont: number }>(`({
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          saveH: document.querySelector("[data-role='save']").getBoundingClientRect().height,
          discardH: document.querySelector("[data-role='discard']").getBoundingClientRect().height,
          cmFont: parseFloat(getComputedStyle(document.querySelector(".cm-editor")).fontSize),
        })`);
        expect(editFrame.overflowX).toBe(false);
        expect(editFrame.saveH).toBeGreaterThanOrEqual(44);
        expect(editFrame.discardH).toBeGreaterThanOrEqual(44);
        expect(editFrame.cmFont).toBeGreaterThanOrEqual(vp.minFont);
      }
    }

    // Restore desktop light mode and clean up draft.
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await req(atom, "DELETE", `/api/v1/atoms/${mdId}/draft`, { session: admin });
  }, 45_000);
});

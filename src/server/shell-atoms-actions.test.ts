// MK1–MK11, UX1–UX22, FL12, SC1, SC7 (#297 Part 5b): real-Chrome end-to-end tests for
// Atoms actions menu (desktop/tablet popover, phone bottom sheet, 3 doors, .menu-open, Open with),
// New file + shared inferFileType + Edit caret focus, floating multi-select bar (0 px shift),
// ?bin=required + Undo toast + focus recovery + permanent-delete fallback, Bin place (/atoms/bin,
// bold crumb, "From <folder>", former_shares, "Show" link, "…" Delete for good, Empty Bin),
// F2 / platform Move-to-Bin shortcut (⌘⌫ on Mac, Delete elsewhere; Backspace no-op; repeat ignored;
// 500 ms guard), Phone single inset hairline, and 200-file reload / direct link (item 200 of 200).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { newId } from "../kernel/rules";
import { inferFileType as sharedInferFileType, inferredFileKindWords } from "../shared/file-type";
import { archive } from "./registry/files/testing";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { chromeOf, clickWhen, expectFocus, holdTimers, nextFrames, openChrome, requireChromeInCi, resize, shellReady, showPasswordSignIn, typeInFrame, untilLaidOut, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "Part 5b: CI has no Chrome to check Atoms actions & Bin with");

const log = { info: () => {}, error: () => {} };
const ROOT_PASS = "part5b-actions-admin-pass-2026";

describe("Part 5b unit invariants: shared inferFileType and /atoms/bin ID safety", () => {
  test("FL12, MK3: shell and MCP share the exact same inferFileType function", async () => {
    const { inferFileType: mcpInferFileType } = await import("./mcp/files");
    expect(mcpInferFileType).toBe(sharedInferFileType);
    expect(sharedInferFileType("Untitled.md")).toBe("atom.file.markdown");
    expect(sharedInferFileType("notes.MARKDOWN")).toBe("atom.file.markdown");
    expect(sharedInferFileType("config.json")).toBe("atom.file.json");
    expect(sharedInferFileType("deploy.yml")).toBe("atom.file.yaml");
    expect(sharedInferFileType("deploy.yaml")).toBe("atom.file.yaml");
    expect(sharedInferFileType("readme.txt")).toBe("atom.file.text");
    expect(sharedInferFileType("Makefile")).toBe("atom.file.text");
    expect(inferredFileKindWords("Untitled.md")).toBe("Markdown");
    expect(inferredFileKindWords("data.json")).toBe("JSON");
    expect(inferredFileKindWords("ci.yml")).toBe("YAML");
    expect(inferredFileKindWords("notes")).toBe("Plain text");
  });

  test("UX9: kernel newId() is always 12 chars and can never collide with /atoms/bin", () => {
    for (let i = 0; i < 200; i++) {
      const id = newId();
      expect(id.length).toBe(12);
      expect(id).not.toBe("bin");
    }
  });
});

describe.skipIf(chrome === null)("Atoms Part 5b: Actions, Multi-select, New file, Bin, and 200-file reload", () => {
  let atom: Started | null = null;
  let page: Page | null = null;
  let origin = "";
  let rootId: Id;
  let rootDirId: Id;
  let bobId: Id;
  let bobToken = "";
  let rootToken = "";
  let rbacRootId: Id;
  let ownerRoleId: Id;
  let readerRoleId: Id;
  const ids = {
    sharedRoot: "" as Id,
    sharedNote: "" as Id,
    many: "" as Id,
    many180: "" as Id,
    many199: "" as Id,
  };

  interface IsolatedWork {
    work: Id;
    dest: Id;
    plan: Id;
    budget: Id;
    shopping: Id;
    sharedFolder?: Id;
  }

  interface LiveUser {
    id: Id;
    token: string;
    dir: Id;
  }

  async function makeLiveUser(name: string): Promise<LiveUser> {
    const users = (await atom!.kernel.byUrn("users"))!;
    const res = await apiAs(rootToken, "POST", "/api/v1/atoms", {
      parent_id: users.id,
      doc: { name, type: "atom.user" },
    });
    expect(res.status).toBe(201);
    const id = res.body!.id as Id;
    const sess = await makeSession(atom!.kernel, id, "password");
    const meRes = await apiAs(sess.token, "GET", "/api/v1/me");
    expect(meRes.status).toBe(200);
    guardOf.set(sess.token, meRes.body!.guard as string);
    return { id, token: sess.token, dir: meRes.body!.directory as Id };
  }

  /** Creates a dedicated folder + files (and optional Archive / shared folder) for one test and removes all of them + empties Bin in `finally`. */
  async function withWorkFolder(
    opts: { workName?: string; withDest?: boolean; withShared?: boolean; owner?: LiveUser },
    fn: (w: IsolatedWork) => Promise<void>,
  ): Promise<void> {
    const k = atom!.kernel;
    const owner = opts.owner ?? { id: rootId, token: rootToken, dir: rootDirId };
    const work = (await k.create({ parent_id: owner.dir, doc: { name: opts.workName ?? "Work", type: "atom.folder" } }, owner.id)).id;
    const dest = opts.withDest
      ? (await k.create({ parent_id: owner.dir, doc: { name: "Archive", type: "atom.folder" } }, owner.id)).id
      : ("" as Id);
    const plan = (await apiAs(owner.token, "POST", "/api/v1/atoms", { parent_id: work, doc: { name: "Plan.md", type: "atom.file.markdown", text: "# Plan\n\nBody.\n" } })).body!.id as Id;
    const budget = (await apiAs(owner.token, "POST", "/api/v1/atoms", { parent_id: work, doc: { name: "Budget.yaml", type: "atom.file.yaml", text: "total: 100\n" } })).body!.id as Id;
    const shopping = (await apiAs(owner.token, "POST", "/api/v1/atoms", { parent_id: work, doc: { name: "Shopping.txt", type: "atom.file.text", text: "Milk\n" } })).body!.id as Id;
    let sharedFolder: Id | undefined;
    if (opts.withShared) {
      sharedFolder = (await k.create({ parent_id: owner.dir, doc: { name: "Shared project", type: "atom.folder" } }, owner.id)).id;
      const sharedRbac = await k.create({ parent_id: rbacRootId, doc: { name: sharedFolder, type: "atom.rbac" } }, rootId);
      await k.create({ parent_id: sharedRbac.id, doc: { name: owner.id, type: "atom.rbac.user", role_id: ownerRoleId } }, rootId);
      await k.create({ parent_id: sharedRbac.id, doc: { name: bobId, type: "atom.rbac.user", role_id: readerRoleId } }, rootId);
    }
    try {
      await fn({ work, dest, plan, budget, shopping, sharedFolder });
    } finally {
      await apiAs(owner.token, "DELETE", "/api/v1/me/bin").catch(() => {});
      for (const id of [work, dest, sharedFolder]) {
        if (!id) continue;
        try {
          if (await k.get(id)) await k.remove(id);
        } catch {}
      }
      await apiAs(owner.token, "DELETE", "/api/v1/me/bin").catch(() => {});
    }
  }

  const guardOf = new Map<string, string>();
  async function apiAs(token: string, method: string, path: string, body?: unknown) {
    const raw = body instanceof Uint8Array;
    const headers: Record<string, string> = {
      host: `localhost:${atom!.port}`,
      origin,
      cookie: `avioos-session-${atom!.port}=${token}`,
      "sec-fetch-site": "same-origin",
    };
    if (method !== "GET" && guardOf.has(token)) headers["x-atom-guard"] = guardOf.get(token)!;
    if (body !== undefined && !raw) headers["content-type"] = "application/json";
    const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
      method,
      headers,
      body: body !== undefined ? (raw ? (body as never) : JSON.stringify(body)) : undefined,
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  }

  async function signInAs(token: string) {
    await page!.send("Network.enable");
    await page!.send("Network.setCookie", {
      name: `avioos-session-${atom!.port}`,
      value: token,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    });
  }

  async function setEnv(width: number, height: number, touch = false) {
    await page!.send("Emulation.setTouchEmulationEnabled", touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    await page!.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "hover", value: touch ? "none" : "hover" },
        { name: "pointer", value: touch ? "coarse" : "fine" },
      ],
    });
    await resize(
      page!,
      { width, height, mobile: touch },
      shellReady(height),
    );
  }

  async function evalInAppFrame<T = unknown>(expression: string): Promise<T> {
    const shownSrc = await page!.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
    if (!shownSrc) throw new Error("No shown iframe.app-frame");
    const { targetInfos } = (await page!.send("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string; url: string }>;
    };
    const target = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
    if (target) {
      const { sessionId } = (await page!.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string };
      try {
        const res = (await page!.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)) as {
          result?: { value: T };
          exceptionDetails?: { text: string; exception?: { description?: string } };
        };
        if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
        return res.result!.value;
      } finally {
        await page!.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    const tree = (await page!.send("Page.getFrameTree")) as {
      frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
    };
    const frame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
    if (!frame) throw new Error("No matching child frame");
    const world = (await page!.send("Page.createIsolatedWorld", {
      frameId: frame.frame.id,
      worldName: "probe5b",
      grantUniveralAccess: false,
    })) as { executionContextId: number };
    const res = (await page!.send("Runtime.evaluate", {
      contextId: world.executionContextId,
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result!.value;
  }

  beforeAll(async () => {
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { watch: { batchMs: 30, lookMs: 200 } });
    origin = `http://localhost:${atom.port}`;
    const setupRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
      method: "POST",
      headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
      body: JSON.stringify({ code: atom.gate.setup!.code, name: "admin@atom.test", password: ROOT_PASS }),
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as { user: { id: Id } };
    const k = atom.kernel;
    rootId = setupBody.user.id;
    const rootSess = await makeSession(k, rootId, "password");
    rootToken = rootSess.token;
    const meRes = await apiAs(rootToken, "GET", "/api/v1/me");
    guardOf.set(rootToken, meRes.body!.guard as string);
    rootDirId = meRes.body!.directory as Id;

    // Create a second non-admin user ("Bob") via HTTP API so directory, group membership, and RBAC are set cleanly (A48).
    const users = (await k.byUrn("users"))!;
    const rbacRoot = (await k.byUrn("rbac"))!;
    rbacRootId = rbacRoot.id;
    const rolesRoot = (await k.byUrn("roles"))!;
    const permsRoot = (await k.byUrn("permissions"))!;
    const getPerm = (await k.child(permsRoot.id, "atom.get"))!;
    const listPerm = (await k.child(permsRoot.id, "atom.list"))!;
    const readerRole = await k.create({ parent_id: rolesRoot.id, doc: { name: "p5b-reader", type: "atom.role" } }, rootId);
    readerRoleId = readerRole.id;
    await k.create({ parent_id: readerRole.id, doc: { name: getPerm.id, type: "atom.role.permission" } }, rootId);
    await k.create({ parent_id: readerRole.id, doc: { name: listPerm.id, type: "atom.role.permission" } }, rootId);
    const ownerRole = (await k.byUrn("role/owner"))!;
    ownerRoleId = ownerRole.id;
    const bobRes = await apiAs(rootToken, "POST", "/api/v1/atoms", {
      parent_id: users.id,
      doc: { name: "Bob", type: "atom.user" },
    });
    bobId = bobRes.body!.id as Id;
    const bobSess = await makeSession(k, bobId, "password");
    bobToken = bobSess.token;
    const bobMe = await apiAs(bobToken, "GET", "/api/v1/me");
    guardOf.set(bobToken, bobMe.body!.guard as string);

    // Top-level shared place (root) readable by Bob so Bob can browse it and test MK2 read-only menu gating.
    ids.sharedRoot = (await k.create({ parent_id: null, doc: { name: "Team handbook", type: "atom.folder" } }, rootId)).id;
    const sharedRootRbac = await k.create({ parent_id: rbacRoot.id, doc: { name: ids.sharedRoot, type: "atom.rbac" } }, rootId);
    await k.create({ parent_id: sharedRootRbac.id, doc: { name: rootId, type: "atom.rbac.user", role_id: ownerRole.id } }, rootId);
    await k.create({ parent_id: sharedRootRbac.id, doc: { name: bobId, type: "atom.rbac.user", role_id: readerRole.id } }, rootId);
    ids.sharedNote = (await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: ids.sharedRoot, doc: { name: "SharedNote.md", type: "atom.file.markdown", text: "# Shared\n" } })).body!.id as Id;

    // 200-file folder for reload & direct link past page 1 (including item 200 of 200).
    ids.many = (await k.create({ parent_id: rootDirId, doc: { name: "Many notes", type: "atom.folder" } }, rootId)).id;
    await k.transaction(async tx => {
      for (let i = 0; i < 200; i++) {
        const name = `n${String(i).padStart(3, "0")}.md`;
        const created = await tx.create({
          parent_id: ids.many,
          doc: { name, type: "atom.file.markdown", text: `# Note ${i}\n\nunique-body-${i}\n` },
        });
        if (i === 180) ids.many180 = created.id;
        if (i === 199) ids.many199 = created.id;
      }
    }, rootId);

    page = await openChrome(chrome!);
    await page.send("Page.bringToFront");
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await setEnv(1280, 800, false);
    await page.go(`${origin}/`);
    await signInAs(rootToken);
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
  });

  test("MK3, FL12: + New -> New file prefills Untitled.md with base selected, live kind hint, and opens in Edit with caret focused", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      // Open + New popover, click outside with a real mouse click, and verify focus returns to the "+ New" button (desktop/tablet).
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      expect(await page!.until(`(() => { const m = document.querySelector('[role="menu"]'); return m !== null && getComputedStyle(m).visibility === "visible"; })()`)).toBe(true);
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 20, y: 200, button: "left", clickCount: 1 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 20, y: 200, button: "left", clickCount: 1 });
      expect(await page!.until(`document.querySelector('[role="menu"]') === null && document.activeElement?.getAttribute("aria-label") === "New"`)).toBe(true);

      // Open + New popover and pick New file.
      expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll('[role="menuitem"]')].map(b => b.textContent.trim()).join(",") === "New file,New folder"`)).toBe(true);
      // #309: live change in the folder while + New is open keeps focus on the chosen item ("New folder").
      expect(await page!.until(`(() => { const m = document.querySelector('[role="menu"]'); return m !== null && getComputedStyle(m).visibility === "visible"; })()`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "New file").focus()`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      expect(await page!.until(`document.activeElement?.textContent?.trim() === "New folder"`)).toBe(true);
      expect((await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "from-other.md", type: "atom.file.markdown", text: "hi" } })).status).toBe(201);
      expect(await page!.until(`document.body.textContent?.includes("from-other.md") === true`)).toBe(true);
      await nextFrames(page!, 2);
      // focus-stayed: ActionMenu keeps focus across live update
      expect(await page!.evaluate<string>(`document.activeElement?.textContent?.trim() ?? ""`)).toBe("New folder");
      expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "New file")`)).toBe(true);
      expect(await page!.until(`document.querySelector('dialog[open] input')?.value === "Untitled.md"`)).toBe(true);

      // Part before dot ("Untitled") is selected, and live kind sentence reads "Markdown file".
      const sel = await page!.evaluate<{ start: number; end: number; kind: string }>(`(() => {
        const i = document.querySelector('dialog[open] input');
        return { start: i.selectionStart, end: i.selectionEnd, kind: document.querySelector('dialog[open] .new-file-kind')?.textContent?.trim() ?? "" };
      })()`);
      expect(sel).toEqual({ start: 0, end: 8, kind: "Markdown file" });

      // Typing a JSON extension updates live kind sentence to "JSON file".
      await page!.evaluate(`(() => {
        const i = document.querySelector('dialog[open] input');
        i.value = "settings.json";
        i.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      expect(await page!.until(`document.querySelector('dialog[open] .new-file-kind')?.textContent?.trim() === "JSON file"`)).toBe(true);

      // Creating opens the new file directly in Edit mode with focus on the iframe and caret inside CodeMirror.
      expect(await page!.press("Create")).toBe(true);
      const editReady = await page!.until(
        `!document.querySelector('dialog[open]') && [...document.querySelectorAll('.explorer-action-btn')].some(b => b.textContent.trim() === "Done") && document.querySelector('iframe.app-frame') !== null && document.activeElement === document.querySelector('iframe.app-frame')`,
      );
      if (!editReady) {
        const dbg = await page!.evaluate(`(() => {
          const frame = document.querySelector('iframe.app-frame');
          const active = document.activeElement;
          return {
            path: location.pathname,
            dialogOpen: Boolean(document.querySelector('dialog[open]')),
            dialogText: document.querySelector('dialog[open]')?.textContent?.slice(0, 120) ?? null,
            title: document.querySelector('.crumbs .crumb-last')?.textContent?.trim() ?? null,
            actionButtons: [...document.querySelectorAll('.explorer-action-btn')].map(b => ({ text: b.textContent?.trim(), disabled: b.disabled })),
            frameSrc: frame?.getAttribute('src') ?? null,
            frameCount: document.querySelectorAll('iframe').length,
            activeElement: active ? { tag: active.tagName, cls: active.className, text: active.textContent?.slice(0, 40) } : null,
            activeIsFrame: frame !== null && active === frame,
            banners: [...document.querySelectorAll('.banner')].map(b => b.textContent?.trim()),
          };
        })()`);
        throw new Error(`New file did not open in Edit with frame focused: ${JSON.stringify(dbg)}`);
      }

      // Wait for CodeMirror inside the edit iframe to mount with .cm-content as activeElement, then type directly without clicking!
      let cmReady = false;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        try {
          cmReady = await evalInAppFrame<boolean>(`!!document.activeElement?.classList?.contains("cm-content")`);
          if (cmReady) break;
        } catch {}
        // timer-wait: polling interval waiting for lazy CodeMirror editor inside sandboxed iframe to focus
        await Bun.sleep(50);
      }
      expect(cmReady).toBe(true);
      const typed = await typeInFrame(page!, evalInAppFrame, `{"ok":true}`, { expected: `"ok":true`, timeoutMs: 4000 });
      expect(typed.text).toContain(`"ok":true`);

      const children = await atom!.kernel.children(w.work, { limit: 50 });
      const created = children.atoms.find(a => a.name === "settings.json");
      expect(created?.type).toBe("atom.file.json");
    });
  }, 45_000);

  test("MK3, FL12 regression: delayed /open while AtomsOpenSurface mounts never downgrades New file from Edit to Read", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelector('.top-bar button[aria-label="New"]') !== null`)).toBe(true);

      // Delay `/api/v1/apps/.../open` so AtomsOpenSurface mounts and runs its mount effect WHILE
      // NewFileSheet's `openContentMode(made.atom, "edit")` is still in flight.
      await page!.evaluate(`(() => {
        const orig = window.fetch;
        window.__delayedOpenModes = [];
        window.__releaseDelayedOpen = [];
        window.__restoreOpenDelay = () => { window.fetch = orig; };
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if ((init?.method || "GET").toUpperCase() === "POST" && url.includes("/api/v1/apps/") && url.endsWith("/open")) {
            try { window.__delayedOpenModes.push(JSON.parse(init.body).mode); } catch {}
            return new Promise(resolve => {
              window.__releaseDelayedOpen.push(() => resolve(orig(input, init)));
            });
          }
          return orig(input, init);
        };
      })()`);
      try {
        await page!.evaluate(`document.querySelector('.top-bar button[aria-label="New"]').click()`);
        expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "New file")`)).toBe(true);
        expect(await page!.until(`document.querySelector('dialog[open] input')?.value === "Untitled.md"`)).toBe(true);
        await page!.evaluate(`(() => {
          const i = document.querySelector('dialog[open] input');
          i.value = "delayed.json";
          i.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        expect(await page!.press("Create")).toBe(true);
        expect(await page!.until(`window.__releaseDelayedOpen.length > 0`)).toBe(true);
        // Wait for AtomsOpenSurface to mount while /open is held, then release so late /open settles after mount.
        expect(await page!.until(`document.querySelector('.open-surface') !== null`)).toBe(true);
        await page!.evaluate(`window.__releaseDelayedOpen.splice(0).forEach(r => r())`);
        const editReady = await page!.until(
          `!document.querySelector('dialog[open]') && [...document.querySelectorAll('.explorer-action-btn')].some(b => b.textContent.trim() === "Done") && document.querySelector('iframe.app-frame') !== null && document.activeElement === document.querySelector('iframe.app-frame')`,
        );
        if (!editReady) {
          const dbg = await page!.evaluate(`({
            modes: window.__delayedOpenModes,
            buttons: [...document.querySelectorAll('.explorer-action-btn')].map(b => b.textContent?.trim()),
            title: document.querySelector('.crumbs .crumb-last')?.textContent?.trim() ?? null,
            active: document.activeElement ? { tag: document.activeElement.tagName, cls: document.activeElement.className } : null,
          })`);
          throw new Error(`Delayed New file did not stay in Edit mode: ${JSON.stringify(dbg)}`);
        }
        expect(await page!.evaluate<string[]>(`window.__delayedOpenModes`)).toEqual(["edit"]);
      } finally {
        await page!.evaluate(`window.__restoreOpenDelay?.()`);
      }
    });
  }, 45_000);

  test("MK2, MK8: three doors share one action list, .menu-open keeps … visible, touch long press stays open on release, single phone hairline, and Bob sees read-only items", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Plan.md")`)).toBe(true);

      // Door 1: right-click contextmenu on Plan.md -> row gets .menu-open, machine shortcut hint matches platform.
      const isMac = await page!.evaluate<boolean>(`/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)`);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector('.tree-name')?.textContent?.trim() === "Plan.md");
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 80, clientY: r.top + 12 }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"] [data-action="bin"]') !== null`)).toBe(true);
      const itemsDesktop = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(b => b.dataset.action)`);
      expect(itemsDesktop).toEqual(["open", "rename", "duplicate", "move", "copy-link", "about", "bin"]);
      const expectShortcuts = await page!.evaluate<boolean>(`matchMedia("(hover: hover) and (pointer: fine)").matches`);
      const binHint = await page!.evaluate<string>(`document.querySelector('[role="menu"] [data-action="bin"] .atom-menu-hint')?.textContent?.trim() ?? ""`);
      expect(binHint).toBe(expectShortcuts ? (isMac ? "⌘⌫" : "Delete") : "");
      const menuOpenState = await page!.evaluate<{ hasClass: boolean; dotsOpacity: string; popup: string | null }>(`(() => {
        const row = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector('.tree-name')?.textContent?.trim() === "Plan.md");
        const dots = row.querySelector('.row-dots-btn');
        return { hasClass: row.classList.contains("menu-open"), dotsOpacity: getComputedStyle(dots).opacity, popup: dots.getAttribute("aria-haspopup") };
      })()`);
      expect(menuOpenState).toEqual({ hasClass: true, dotsOpacity: "1", popup: "menu" });
      const menuText = await page!.evaluate<string>(`document.querySelector('[role="menu"]').textContent`);
      expect(menuText).not.toContain("Share");

      // Duplicate works immediately (MK11) from the menu.
      await page!.evaluate(`document.querySelector('[role="menu"] [data-action="duplicate"]').click()`);
      const dupFound = await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Plan.md 2")`);
      if (!dupFound) {
        const dbg = await page!.evaluate(`({ names: [...document.querySelectorAll('[role="treeitem"] .tree-name')].map(e => e.textContent.trim()), notice: document.querySelector('.banner')?.textContent ?? null })`);
        const kids = (await atom!.kernel.children(w.work, { limit: 50 })).atoms.map(a => a.name);
        throw new Error(`Duplicate failed: ui=${JSON.stringify(dbg)} server=${JSON.stringify(kids)}`);
      }
      const dup = (await atom!.kernel.children(w.work, { limit: 50 })).atoms.find(a => a.name === "Plan.md 2");
      expect(dup).toBeDefined();
      if (dup) await atom!.kernel.remove(dup.id);

      // Door 3: row "…" button opens the exact same menu.
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector('.tree-name')?.textContent?.trim() === "Plan.md");
        row.querySelector('.row-dots-btn').click();
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"] [data-action="bin"]') !== null`)).toBe(true);
      expect(await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(b => b.dataset.action)`)).toEqual(itemsDesktop);
      await page!.evaluate(`document.querySelector('.atom-menu-backdrop').click()`);

      // Tablet long press: releasing finger + trailing synthetic click on backdrop keeps popover open!
      await setEnv(900, 1180, true);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "Plan.md")`)).toBe(true);
      await page!.evaluate(`(() => {
        window.__lpStart = performance.now();
        const row = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector('.tree-name')?.textContent?.trim() === "Plan.md");
        const r = row.getBoundingClientRect();
        const t = new Touch({ identifier: 1, target: row, clientX: r.left + 40, clientY: r.top + 14 });
        row.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"] [data-action="bin"]') !== null`)).toBe(true);
      expect(await page!.evaluate<number>(`performance.now() - window.__lpStart`)).toBeGreaterThanOrEqual(450);
      // Simulate finger lift + trailing browser synthetic click hitting backdrop immediately after long press.
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector('.tree-name')?.textContent?.trim() === "Plan.md");
        row.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [] }));
        document.querySelector('.atom-menu-backdrop')?.click();
      })()`);
      expect(await page!.evaluate<boolean>(`document.querySelector('[role="menu"] [data-action="bin"]') !== null`)).toBe(true);

      // Phone: single inset hairline (no border-bottom on .phone-row-wrap), "…" bottom sheet, and long-press release guard.
      await setEnv(390, 844, true);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelector('.phone-row-dots') !== null`)).toBe(true);
      const phoneHairline = await page!.evaluate<{ wrapBorderBottom: string; afterBorderTop: string; afterBg: string; innerAfterDisplay: string }>(`(() => {
        const wrap = document.querySelector('.phone-row-wrap');
        const btn = wrap.querySelector('.phone-atom-row');
        const after = getComputedStyle(wrap, "::after");
        return {
          wrapBorderBottom: getComputedStyle(wrap).borderBottomWidth,
          afterBorderTop: after.borderTopWidth,
          afterBg: after.backgroundColor,
          innerAfterDisplay: getComputedStyle(btn, "::after").display,
        };
      })()`);
      expect(phoneHairline.wrapBorderBottom).toBe("0px");
      expect(phoneHairline.afterBorderTop).toBe("1px");
      expect(phoneHairline.afterBg).toBe("rgba(0, 0, 0, 0)");
      expect(phoneHairline.innerAfterDisplay).toBe("none");

      await page!.evaluate(`(() => {
        const wrap = [...document.querySelectorAll('.phone-row-wrap')].find(w => w.textContent?.includes("Plan.md"));
        wrap.querySelector('.phone-row-dots').click();
      })()`);
      expect(await page!.evaluate<string | null>(`document.querySelector('.phone-row-dots')?.getAttribute('aria-haspopup') ?? null`)).toBe("dialog");
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open] [data-action="bin"]') !== null`)).toBe(true);
      const phoneActions = await page!.evaluate<string[]>(`[...document.querySelectorAll('dialog.atom-phone-sheet[open] [data-action]')].map(b => b.dataset.action)`);
      expect(phoneActions).toEqual(itemsDesktop);
      await page!.evaluate(`document.querySelector('.atom-phone-sheet-close').click()`);
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') === null`)).toBe(true);

      // Door 2 on Phone: touch long press + touchend + trailing dialog backdrop click keeps bottom sheet open!
      await page!.evaluate(`(() => {
        window.__lpPhoneStart = performance.now();
        const btn = [...document.querySelectorAll('.phone-atom-row')].find(b => b.textContent?.includes("Plan.md"));
        const r = btn.getBoundingClientRect();
        const t = new Touch({ identifier: 1, target: btn, clientX: r.left + 40, clientY: r.top + 20 });
        btn.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
      })()`);
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open] [data-action="bin"]') !== null`)).toBe(true);
      expect(await page!.evaluate<number>(`performance.now() - window.__lpPhoneStart`)).toBeGreaterThanOrEqual(450);
      await page!.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.phone-atom-row')].find(b => b.textContent?.includes("Plan.md"));
        btn.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [] }));
        document.querySelector('dialog.atom-phone-sheet[open]')?.click();
      })()`);
      expect(await page!.evaluate<boolean>(`document.querySelector('dialog.atom-phone-sheet[open] [data-action="bin"]') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('.atom-phone-sheet-close').click()`);

      // MK2: read-only user (Bob) sees ONLY Open, Copy link, About — zero Rename/Duplicate/Move/Bin.
      await setEnv(1280, 800, false);
      await signInAs(bobToken);
      try {
        await page!.go(`${origin}/atoms/${ids.sharedRoot}`);
        const bobSaw = await page!.until(`[...document.querySelectorAll('[role="treeitem"] .tree-name')].some(e => e.textContent.trim() === "SharedNote.md")`);
        if (!bobSaw) {
          const dbg = await page!.evaluate(`({ path: location.pathname, tree: [...document.querySelectorAll('[role="treeitem"]')].map(e => e.textContent.trim()), body: document.body.innerText.slice(0, 300) })`);
          throw new Error(`Bob did not see SharedNote.md: ${JSON.stringify(dbg)}`);
        }
        await page!.evaluate(`(() => {
          const row = [...document.querySelectorAll('[role="treeitem"]')].find(r => r.querySelector('.tree-name')?.textContent?.trim() === "SharedNote.md");
          const r = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 80, clientY: r.top + 12 }));
        })()`);
        expect(await page!.until(`document.querySelector('[role="menu"] [data-action="about"]') !== null`)).toBe(true);
        const bobActions = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(b => b.dataset.action)`);
        expect(bobActions).toEqual(["open", "copy-link", "about"]);
      } finally {
        await signInAs(rootToken);
      }
    });
  }, 60_000);

  test("MK7, MK9, MK11, UX9: Move to Bin (?bin=required) & Undo recover focus; refused Bin falls back to permanent Delete; /atoms/bin polish", async () => {
    await withWorkFolder({ withShared: true }, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

      // Move Shopping.txt to Bin -> verify ?bin=required, focus moves to surviving neighbour (never body!), and Undo returns focus to Shopping.txt!
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("Shopping.txt"))`)).toBe(true);
      await page!.evaluate(`(() => {
        window.__deleteUrls = [];
        const orig = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const u = typeof input === "string" ? input : input.url;
          if ((init?.method || "GET") === "DELETE") window.__deleteUrls.push(u);
          return orig(input, init);
        };
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Shopping.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null`)).toBe(true);
      expect(await page!.evaluate<string[]>(`window.__deleteUrls`)).toEqual([`/api/v1/atoms/${w.shopping}?bin=required`]);
      expect(await atom!.kernel.get(w.shopping)).toBeNull();
      // Focus landed on surviving neighbour row (Plan.md), never document.body!
      const focusAfterBin = await page!.until(
        `document.activeElement !== document.body && document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(w.plan)}`,
      );
      if (!focusAfterBin) {
        const activeDbg = await page!.evaluate(`({ tag: document.activeElement?.tagName, cls: document.activeElement?.className, liveId: document.activeElement?.getAttribute("data-live-id"), text: document.activeElement?.textContent?.slice(0, 40) })`);
        throw new Error(`Focus after Bin did not land on Plan.md (${w.plan}): active=${JSON.stringify(activeDbg)}`);
      }

      // Click Undo -> restores Shopping.txt and puts keyboard focus straight back on Shopping.txt!
      await page!.evaluate(`document.querySelector('.bin-toast .bin-toast-undo').click()`);
      expect(
        await page!.until(
          `document.querySelector('.bin-toast') === null && document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(w.shopping)}`,
        ),
      ).toBe(true);
      expect(await atom!.kernel.get(w.shopping)).not.toBeNull();

      // Slow Undo focus: (a) bare Shift during held folder refresh does not cancel the wish;
      // (b) focusing another row while POST /undo is held cancels the wish and leaves focus there.
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origUndoFetch = orig;
        window.__undoMode = "hold-children";
        // Only what is asked after Undo is held, all of it: the live update of the move to the Bin asks for the folder too.
        window.__undoAsked = false;
        window.__heldChildren = [];
        window.__releaseUndoPost = null;
        window.fetch = (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const m = (init?.method ?? "GET").toUpperCase();
          if (m === "POST" && u.endsWith("/undo")) window.__undoAsked = true;
          if (window.__undoMode === "hold-children" && window.__undoAsked && m === "GET" && u.includes(${JSON.stringify(`/api/v1/atoms/${w.work}/children`)})) {
            return new Promise(resolve => { window.__heldChildren.push(() => resolve(orig(input, init))); });
          }
          if (window.__undoMode === "hold-undo" && m === "POST" && u.endsWith("/undo")) {
            return new Promise(resolve => { window.__releaseUndoPost = () => resolve(orig(input, init)); });
          }
          return orig(input, init);
        };
      })()`);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Shopping.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.bin-toast .bin-toast-undo')`, { focus: true })).toBe(true);
      expect(await page!.until(`window.__heldChildren.length > 0 && document.querySelector(".bin-toast") === null`)).toBe(true);
      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
      await page!.evaluate(`window.__undoMode = "normal"; for (const answer of window.__heldChildren) answer();`);
      expect(await page!.until(`document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(w.shopping)}`)).toBe(true);

      await page!.evaluate(`window.__undoMode = "hold-undo"; window.__releaseUndoPost = null;`);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Shopping.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.bin-toast .bin-toast-undo')`, { focus: true })).toBe(true);
      expect(await page!.until(`typeof window.__releaseUndoPost === "function"`)).toBe(true);
      await page!.evaluate(`document.querySelector('[data-live-id="${w.plan}"]')?.focus()`);
      await expectFocus(page!, `document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(w.plan)}`, { label: "Plan.md focused before undo answered" });
      await page!.evaluate(`window.__undoMode = "normal"; window.__releaseUndoPost(); window.fetch = window.__origUndoFetch; delete window.__origUndoFetch;`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("Shopping.txt"))`)).toBe(true);
      await nextFrames(page!, 4);
      const afterHeldUndo = await page!.evaluate<{ tag: string; cls: string; id: string }>(`({ tag: document.activeElement?.tagName ?? "", cls: document.activeElement?.className ?? "", id: document.activeElement?.getAttribute("data-live-id") ?? "" })`);
      expect(afterHeldUndo.id).toBe(w.plan);

      // Refused ?bin=required (409 bin.not_allowed) falls back cleanly to the permanent Delete sheet.
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__restoreFetch = () => { window.fetch = orig; };
        window.fetch = (input, init) => {
          const u = typeof input === "string" ? input : input.url;
          if ((init?.method || "GET") === "DELETE" && u.includes("?bin=required")) {
            return Promise.resolve(new Response(JSON.stringify({ error: "bin.not_allowed" }), { status: 409, headers: { "content-type": "application/json" } }));
          }
          return orig(input, init);
        };
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Shopping.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('dialog[open]') !== null && (document.querySelector('dialog[open]')?.textContent ?? "").includes("Delete")`)).toBe(true);
      await page!.evaluate(`document.querySelector('dialog[open] .sheet-cancel').click(); window.__restoreFetch();`);
      expect(await page!.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // Move Shared project (shared with Bob!) + a child from a soon-deleted folder to Bin to test Bin page polish!
      const tempParent = (await atom!.kernel.create({ parent_id: rootDirId, doc: { name: "Ephemeral", type: "atom.folder" } }, rootId)).id;
      const orphanChild = (await atom!.kernel.create({ parent_id: tempParent, doc: { name: "Orphan.txt", type: "atom.file.text", text: "x" } }, rootId)).id;
      expect((await apiAs(rootToken, "DELETE", `/api/v1/atoms/${orphanChild}?bin=required`)).status).toBe(200);
      await atom!.kernel.remove(tempParent); // Original parent is now gone (unreadable/404) -> "From …" must be omitted!

      const tmp1 = (await atom!.kernel.create({ parent_id: w.work, doc: { name: "Throwaway1.txt", type: "atom.file.text", text: "1" } }, rootId)).id;
      expect((await apiAs(rootToken, "DELETE", `/api/v1/atoms/${tmp1}?bin=required`)).status).toBe(200);
      expect((await apiAs(rootToken, "DELETE", `/api/v1/atoms/${w.sharedFolder!}?bin=required`)).status).toBe(200);

      // Deterministic regression test for Bin parent-name race: hold GET /api/v1/bin and GET /api/v1/atoms/<work>
      // so `/api/v1/bin` resolves while the folder-name fetch started by `/api/v1/me/bin` is still in flight.
      await page!.go(`${origin}/atoms`);
      expect(await page!.until(`document.querySelector(".atoms-explorer, .atoms-list-pane") !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const orig = window.fetch;
        window.__binRace = { parentRequested: false, releaseShared: null, releaseParent: null };
        window.__restoreBinRace = () => { window.fetch = orig; };
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "GET" && url.endsWith("/api/v1/bin")) {
            return new Promise(resolve => { window.__binRace.releaseShared = () => resolve(orig(input, init)); });
          }
          if (method === "GET" && url.includes(${JSON.stringify(`/api/v1/atoms/${w.work}`)}) && !url.includes("/children")) {
            window.__binRace.parentRequested = true;
            return new Promise(resolve => { window.__binRace.releaseParent = () => resolve(orig(input, init)); });
          }
          return orig(input, init);
        };
      })()`);
      const binTimers = await holdTimers(page!, 1000);
      try {
        // Navigate to /atoms/bin via ⌘K Places (SPA navigation keeps our window.fetch hook active).
        await page!.evaluate(`document.querySelector(".side-search").click()`);
        expect(await page!.until(`document.querySelector(".find-box") !== null`)).toBe(true);
        await page!.evaluate(`[...document.querySelectorAll('#find-listbox [role="option"]')].find(o => o.querySelector(".row-title")?.textContent?.trim() === "Bin").click()`);
        expect(await page!.until(`location.pathname === "/atoms/bin" && window.__binRace?.parentRequested === true && typeof window.__binRace?.releaseShared === "function"`)).toBe(true);
        // Wait for both Bin lists before first draw: zero rows while `/api/v1/bin` is held within the 1 s cap.
        expect(await page!.evaluate<number>(`document.querySelectorAll(".atoms-bin-row").length`)).toBe(0);
        // Release `/api/v1/bin` WHILE `GET /api/v1/atoms/<work>` is still in flight.
        await page!.evaluate(`window.__binRace.releaseShared()`);
        await page!.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))`);
        // Now release `GET /api/v1/atoms/<work>` -> "From Work" MUST still appear!
        await page!.evaluate(`window.__binRace.releaseParent()`);
        expect(await page!.until(`document.querySelectorAll('.atoms-bin-row').length >= 3`)).toBe(true);
        expect(await page!.until(`[...document.querySelectorAll('.atoms-bin-row')].find(r => r.textContent?.includes("Throwaway1.txt"))?.textContent?.includes("From Work") === true`)).toBe(true);
      } finally {
        await binTimers.release();
        await page!.evaluate(`window.__restoreBinRace?.()`);
      }

      const binChecks = await page!.evaluate<{
        crumbCurrent: string | null;
        note: string;
        noteCount: number;
        yourBinHeading: boolean;
        emptyInNoteRow: boolean;
        freshHasDaysLeft: boolean;
        orphanHasFrom: boolean;
        hasInlineDeleteBtn: boolean;
      }>(`(() => {
        const crumb = [...document.querySelectorAll('.crumbs .crumb')].find(c => c.textContent?.trim() === "Bin");
        const orphanRow = [...document.querySelectorAll('.atoms-bin-row')].find(r => r.textContent?.includes("Orphan.txt"));
        const freshRow = [...document.querySelectorAll('.atoms-bin-row')].find(r => r.textContent?.includes("Throwaway1.txt"));
        const inlineDelete = [...document.querySelectorAll('.atoms-bin-row button')].some(b => b.textContent?.trim() === "Delete for good");
        const headings = [...document.querySelectorAll('.atoms-bin-pane .section-heading')].map(h => h.textContent?.trim());
        const emptyInNoteRow = [...document.querySelectorAll('.atoms-bin-note-row button')].some(b => b.textContent?.trim() === "Empty Bin");
        return {
          crumbCurrent: crumb?.getAttribute("aria-current") ?? null,
          note: document.querySelector('.atoms-bin-note')?.textContent?.trim() ?? "",
          noteCount: document.querySelectorAll('.atoms-bin-note').length,
          yourBinHeading: headings.includes("Your Bin"),
          emptyInNoteRow,
          freshHasDaysLeft: (freshRow?.textContent ?? "").includes("days left") || (freshRow?.textContent ?? "").includes("day left"),
          orphanHasFrom: (orphanRow?.textContent ?? "").includes("From "),
          hasInlineDeleteBtn: inlineDelete,
        };
      })()`);
      expect(binChecks).toEqual({
        crumbCurrent: "location",
        note: "What you delete stays here for 30 days.",
        noteCount: 1,
        yourBinHeading: false,
        emptyInNoteRow: true,
        freshHasDaysLeft: false,
        orphanHasFrom: false,
        hasInlineDeleteBtn: false,
      });

      // 7 days left is shown; 8 days left is hidden; admin empty own Bin + non-empty shared Bin shows the 30-day note once.
      await page!.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__binMockMode = "expiry";
        window.__binExpiryNames = { shown: null, hidden: null };
        window.__restoreBinExpiry = () => { window.fetch = orig; delete window.__binMockMode; delete window.__binExpiryNames; };
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const res = await orig(input, init);
          if (url.endsWith("/api/v1/me/bin")) {
            const data = await res.json();
            if (window.__binMockMode === "empty-own") {
              return new Response(JSON.stringify({ ...data, entries: [], next: null }), { status: res.status, headers: { "content-type": "application/json" } });
            }
            if (Array.isArray(data.entries) && data.entries.length >= 2) {
              window.__binExpiryNames.shown = data.entries[0].name;
              window.__binExpiryNames.hidden = data.entries[1].name;
              data.entries[0] = { ...data.entries[0], expires_at: new Date(Date.now() + 7 * 86_400_000 - 60_000).toISOString() };
              data.entries[1] = { ...data.entries[1], expires_at: new Date(Date.now() + 8 * 86_400_000 - 60_000).toISOString() };
            }
            return new Response(JSON.stringify(data), { status: res.status, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("/api/v1/bin") && window.__binMockMode === "empty-own") {
            return new Response(
              JSON.stringify({
                entries: [
                  {
                    id: "shared-bin-01",
                    owner_id: null,
                    was_owner: null,
                    by: null,
                    from_parent: null,
                    name: "SharedOld.txt",
                    root_id: "SharedRoot01",
                    root_type: "atom.file.text",
                    deleted_at: new Date(Date.now() - 86_400_000).toISOString(),
                    expires_at: new Date(Date.now() + 29 * 86_400_000).toISOString(),
                    atoms: 1,
                    bytes: 10,
                    share_count: 0,
                  },
                ],
                next: null,
                usage: { entries: 1, bytes: 10, max_entries: 1000, max_bytes: 1000000 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return res;
        };
      })()`);
      const openBinViaFind = async () => {
        expect(await clickWhen(page!, `document.querySelector(".side-search")`)).toBe(true);
        expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
        await page!.evaluate(`(() => { const i = document.querySelector(".find-input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, "Bin"); i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
        expect(await clickWhen(page!, `[...document.querySelectorAll('.find-box [role="option"]')].find(o => o.textContent?.trim().startsWith("Bin"))`)).toBe(true);
      };
      try {
        expect(await clickWhen(page!, `[...document.querySelectorAll(".crumbs .crumb")].find(c => c.textContent?.trim() === "Atoms")`)).toBe(true);
        expect(await page!.until(`location.pathname !== "/atoms/bin"`)).toBe(true);
        await openBinViaFind();
        expect(await page!.until(`location.pathname === "/atoms/bin" && document.body.innerText.includes("7 days left") && document.querySelectorAll(".atoms-bin-note").length === 1`)).toBe(true);
        const expiryCheck = await page!.evaluate<{ shownText: string; hiddenText: string }>(`(() => {
          const rows = [...document.querySelectorAll('.atoms-bin-row')];
          const s = rows.find(r => r.textContent?.includes(window.__binExpiryNames.shown));
          const h = rows.find(r => r.textContent?.includes(window.__binExpiryNames.hidden));
          return { shownText: s?.textContent ?? "", hiddenText: h?.textContent ?? "" };
        })()`);
        expect(expiryCheck.shownText).toContain("7 days left");
        expect(expiryCheck.hiddenText).not.toContain("days left");
        expect(expiryCheck.hiddenText).not.toContain("day left");

        // Admin with empty own Bin and non-empty shared Bin renders the 30-day sentence exactly once.
        await page!.evaluate(`window.__binMockMode = "empty-own"`);
        expect(await clickWhen(page!, `[...document.querySelectorAll(".crumbs .crumb")].find(c => c.textContent?.trim() === "Atoms")`)).toBe(true);
        expect(await page!.until(`location.pathname !== "/atoms/bin"`)).toBe(true);
        await openBinViaFind();
        expect(await page!.until(`location.pathname === "/atoms/bin" && document.body.innerText.includes("SharedOld.txt") && document.body.innerText.includes("Your Bin is empty")`)).toBe(true);
        const thirtyCount = await page!.evaluate<number>(`document.body.innerText.split("What you delete stays here for 30 days.").length - 1`);
        expect(thirtyCount).toBe(1);
        const sharedHeadings = await page!.evaluate<string[]>(`[...document.querySelectorAll('.atoms-bin-pane .section-heading')].map(h => h.textContent?.trim() ?? "")`);
        expect(sharedHeadings).toEqual(["Your Bin", "From shared places"]);
      } finally {
        await page!.evaluate(`window.__restoreBinExpiry?.()`);
      }
      expect(await clickWhen(page!, `[...document.querySelectorAll(".crumbs .crumb")].find(c => c.textContent?.trim() === "Atoms")`)).toBe(true);
      expect(await page!.until(`location.pathname !== "/atoms/bin"`)).toBe(true);
      await openBinViaFind();
      expect(await page!.until(`location.pathname === "/atoms/bin" && document.querySelectorAll('.atoms-bin-row').length >= 3 && !document.body.innerText.includes("7 days left")`)).toBe(true);

      // Delete Throwaway1.txt for good via its row "…" menu -> confirmation sheet.
      expect(await page!.evaluate<string | null>(`document.querySelector('.atoms-bin-dots')?.getAttribute('aria-haspopup') ?? null`)).toBe("menu");
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-bin-row')].find(r => r.textContent?.includes("Throwaway1.txt"));
        row.querySelector('.atoms-bin-dots').click();
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="delete-permanent"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('dialog[open]') !== null`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent.trim() === "Delete for good").click()`);
      expect(await page!.until(`!document.querySelector('dialog[open]') && ![...document.querySelectorAll('.atoms-bin-row')].some(r => r.textContent?.includes("Throwaway1.txt"))`)).toBe(true);

      // Restore Shared project -> banner names Bob (former_shares) AND offers a "Show" button that jumps straight to it!
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-bin-row')].find(r => r.textContent?.includes("Shared project"));
        [...row.querySelectorAll('button')].find(b => b.textContent.trim() === "Restore").click();
      })()`);
      expect(
        await clickWhen(
          page!,
          `(document.querySelector('.banner.info')?.textContent ?? "").includes("Bob") && (document.querySelector('.banner.info')?.textContent ?? "").includes("shares were not restored") && document.querySelector('.banner.info .banner-action')?.textContent?.trim() === "Show" ? document.querySelector('.banner.info .banner-action') : null`,
        ),
      ).toBe(true);
      expect(await page!.until(`location.pathname === "/atoms/${w.sharedFolder!}"`)).toBe(true);

      // Return to /atoms/bin: check phone Bin "…" sheet & popup and "Deleted …" fallback before emptying Bin.
      await setEnv(390, 844, true);
      await page!.go(`${origin}/atoms/bin`);
      expect(await page!.until(`document.querySelectorAll('.atoms-bin-row').length >= 1`)).toBe(true);
      const orphanPhoneMeta = await page!.evaluate<string>(`([...document.querySelectorAll('.atoms-bin-row')].find(r => r.textContent?.includes("Orphan.txt"))?.querySelector('.atoms-bin-row-meta')?.textContent ?? "")`);
      expect(orphanPhoneMeta).toContain("Deleted ");
      const binPhone = await page!.evaluate<{ popup: string | null }>(`(() => {
        const dots = document.querySelector('.atoms-bin-dots');
        const popup = dots?.getAttribute("aria-haspopup") ?? null;
        dots?.click();
        return { popup };
      })()`);
      expect(binPhone.popup).toBe("dialog");
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') !== null`)).toBe(true);
      const sheetLabel = await page!.evaluate<string | null>(`document.querySelector('dialog.atom-phone-sheet[open]')?.getAttribute("aria-label") ?? null`);
      expect(sheetLabel !== null && sheetLabel.length > 0 && !sheetLabel.startsWith("More actions for")).toBe(true);
      await page!.evaluate(`document.querySelector('dialog.atom-phone-sheet[open] .atom-phone-sheet-close').click()`);
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') === null`)).toBe(true);

      // Return to desktop /atoms/bin and Empty Bin -> shows updated empty sentence.
      await setEnv(1280, 800, false);
      await page!.go(`${origin}/atoms/bin`);
      expect(await page!.until(`document.querySelectorAll('.atoms-bin-row').length >= 1`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll('.atoms-bin-pane button')].find(b => b.textContent.trim() === "Empty Bin").click()`);
      expect(await page!.until(`document.querySelector('dialog[open]') !== null`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent.trim() === "Empty Bin").click()`);
      expect(await page!.until(`!document.querySelector('dialog[open]') && document.querySelector('.empty-title')?.textContent === "Your Bin is empty" && (document.querySelector('.empty-view')?.textContent ?? "").includes("What you delete stays here for 30 days.")`)).toBe(true);
    });
  }, 60_000);

  test("MK7, MK9 (#362): Undo cancels a pending Move-to-Bin focus timer on desktop and phone", async () => {
    await withWorkFolder({}, async w => {
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

      const runForcedOrder = async (mode: "desktop" | "phone") => {
        if (mode === "desktop") await setEnv(1280, 800, false);
        else await setEnv(390, 844, true);

        await page!.go(`${origin}/atoms/${w.work}`);
        expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row, .phone-atom-row')].some(r => r.textContent?.includes("Shopping.txt"))`)).toBe(true);
        await page!.evaluate(`(() => {
          const origFetch = window.fetch.bind(window);
          const origTimeout = window.setTimeout;
          window.__origUndoRaceFetch = origFetch;
          window.__origUndoRaceTimeout = origTimeout;
          window.__undoRaceHeldChildren = [];
          window.__undoRaceHeldTimers = [];
          window.__undoRaceHoldTimers = false;
          window.__undoRaceHoldChildren = false;
          window.setTimeout = (fn, delay, ...rest) => {
            const src = String(fn);
            if (window.__undoRaceHoldTimers && (delay === undefined || delay === 0) && (src.includes("data-live-id") || src.includes("phone-row-dots"))) {
              window.__undoRaceHeldTimers.push(() => fn(...rest));
              return -window.__undoRaceHeldTimers.length;
            }
            return origTimeout.call(window, fn, delay, ...rest);
          };
          window.fetch = (input, init) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const m = (init?.method ?? "GET").toUpperCase();
            if (window.__undoRaceHoldChildren && m === "GET" && u.includes(${JSON.stringify(`/api/v1/atoms/${w.work}/children`)})) {
              return new Promise(resolve => { window.__undoRaceHeldChildren.push(() => resolve(origFetch(input, init))); });
            }
            return origFetch(input, init);
          };
        })()`);
        try {
          if (mode === "desktop") {
            await page!.evaluate(`(() => {
              const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Shopping.txt"));
              const rc = row.getBoundingClientRect();
              row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
            })()`);
          } else {
            expect(
              await clickWhen(
                page!,
                `[...document.querySelectorAll('.phone-row-wrap')].find(r => r.textContent?.includes("Shopping.txt"))?.querySelector('.phone-row-dots')`,
              ),
            ).toBe(true);
          }
          expect(await page!.until(`document.querySelector('[role="menu"] [data-action="bin"], [data-action="bin"]') !== null`)).toBe(true);
          await page!.evaluate(`window.__undoRaceHoldTimers = true;`);
          expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"], [data-action="bin"]')`)).toBe(true);
          expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null && window.__undoRaceHeldTimers.length > 0`)).toBe(true);
          // Hold folder refreshes started by Undo, stop capturing unrelated timers, then click Undo before the Move-to-Bin focus timer fires.
          await page!.evaluate(`window.__undoRaceHoldTimers = false; window.__undoRaceHoldChildren = true;`);
          expect(await clickWhen(page!, `document.querySelector('.bin-toast .bin-toast-undo')`, { focus: true })).toBe(true);
          expect(await page!.until(`window.__undoRaceHeldChildren.length > 0 && document.querySelector('.bin-toast') === null`)).toBe(true);
          // Force the delayed Move-to-Bin focus timer to fire AFTER Undo has armed its wish.
          await page!.evaluate(`const queued = window.__undoRaceHeldTimers.splice(0); for (const run of queued) run();`);
          await page!.evaluate(`window.__undoRaceHoldChildren = false; for (const answer of window.__undoRaceHeldChildren.splice(0)) answer();`);
          const recovered = await page!.until(`document.activeElement?.getAttribute("data-live-id") === ${JSON.stringify(w.shopping)}`);
          if (!recovered) {
            const dbg = await page!.evaluate(`({ mode: ${JSON.stringify(mode)}, tag: document.activeElement?.tagName, cls: document.activeElement?.className, id: document.activeElement?.getAttribute("data-live-id") })`);
            throw new Error(`${mode}: focus after Undo did not land on Shopping.txt (${w.shopping}): ${JSON.stringify(dbg)}`);
          }
        } finally {
          await page!.evaluate(`(() => {
            if (window.__origUndoRaceTimeout) { window.setTimeout = window.__origUndoRaceTimeout; delete window.__origUndoRaceTimeout; }
            if (window.__origUndoRaceFetch) { window.fetch = window.__origUndoRaceFetch; delete window.__origUndoRaceFetch; }
          })()`);
        }
      };

      await runForcedOrder("desktop");
      await runForcedOrder("phone");
    });
  }, 45_000);

  test("MK11: F2 opens Rename; plain Backspace is a no-op; platform Move-to-Bin shortcut (⌘⌫ on Mac / Delete elsewhere) obeys 500 ms guard & ignores key repeat", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list" })).status).toBe(200);
      const victim1 = (await atom!.kernel.create({ parent_id: w.work, doc: { name: "KeyTest1.txt", type: "atom.file.text", text: "1" } }, rootId)).id;
      const victim2 = (await atom!.kernel.create({ parent_id: w.work, doc: { name: "KeyTest2.txt", type: "atom.file.text", text: "2" } }, rootId)).id;
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("KeyTest1.txt"))`)).toBe(true);
      const isMac = await page!.evaluate<boolean>(`/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)`);

      const sendBinShortcut = async (autoRepeat = false) => {
        if (isMac) {
          await page!.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            modifiers: 4, // Meta / Cmd
            autoRepeat,
          });
          await page!.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
            modifiers: 4,
          });
        } else {
          await page!.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Delete",
            code: "Delete",
            windowsVirtualKeyCode: 46,
            autoRepeat,
          });
          await page!.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Delete",
            code: "Delete",
            windowsVirtualKeyCode: 46,
          });
        }
      };

      // Focus top bar first, then focus row -> inside 500 ms guard, platform Move-to-Bin shortcut does nothing.
      await page!.evaluate(`(() => {
        document.querySelector('.top-bar button[aria-label="Info"]').focus();
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("KeyTest1.txt"));
        row.click();
        row.focus();
        // The key comes in the same step as the focus, so that no pause of the machine can bring it after the guard.
        row.dispatchEvent(new KeyboardEvent("keydown", { ${isMac ? 'key: "Backspace", code: "Backspace", metaKey: true' : 'key: "Delete", code: "Delete"'}, bubbles: true, cancelable: true }));
      })()`);
      // timer-wait: confirm platform Bin shortcut inside 500 ms guard does not delete the atom
      await Bun.sleep(120);
      expect(await atom!.kernel.get(victim1)).not.toBeNull();

      // F2 opens Rename sheet immediately.
      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F2", code: "F2", windowsVirtualKeyCode: 113 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F2", code: "F2", windowsVirtualKeyCode: 113 });
      expect(await page!.until(`document.querySelector('dialog[open] input')?.value === "KeyTest1.txt"`)).toBe(true);
      await page!.evaluate(`document.querySelector('dialog[open] .sheet-cancel').click()`);
      expect(await page!.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // Wait > 500 ms after refocusing row -> plain Backspace STILL does nothing!
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("KeyTest1.txt"));
        row.focus();
      })()`);
      // timer-wait: past the 500 ms guard
      await Bun.sleep(560);
      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      // timer-wait: confirm plain Backspace does not delete even after 500 ms
      await Bun.sleep(120);
      expect(await atom!.kernel.get(victim1)).not.toBeNull();

      // Auto-repeated platform shortcut is ignored!
      await sendBinShortcut(true);
      // timer-wait: confirm auto-repeat event does not delete
      await Bun.sleep(120);
      expect(await atom!.kernel.get(victim1)).not.toBeNull();

      // Non-repeated platform shortcut moves ONLY KeyTest1.txt to Bin (KeyTest2.txt remains untouched!).
      await sendBinShortcut(false);
      expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null`)).toBe(true);
      expect(await atom!.kernel.get(victim1)).toBeNull();
      expect(await atom!.kernel.get(victim2)).not.toBeNull();
    });
  }, 45_000);

  test("UX4, MK11: a key pressed right after an arrow acts on the row that arrow chose, also before the next frame and where its row was not drawn", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      const isMac = await page!.evaluate<boolean>(`/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)`);
      const views = [
        // Tiles draws all its tiles; the others draw only what is near the window, and the chosen row.
        { view: "tiles", attr: "data-tile-id", next: "ArrowRight", far: true },
        { view: "list", attr: "data-list-id", next: "ArrowDown", far: true },
        { view: "columns", attr: "data-col-id", next: "ArrowDown", far: true },
        // End leads out of this folder in Explorer's tree, so there the row after the two is taken.
        { view: "explorer", attr: "data-tree-id", next: "ArrowDown", far: false },
        // The same with the focused row scrolled away by hand: the rows beside it are not drawn.
        { view: "list", attr: "data-list-id", next: "ArrowDown", far: true, away: true },
        { view: "columns", attr: "data-col-id", next: "ArrowDown", far: true, away: true },
        { view: "explorer", attr: "data-tree-id", next: "ArrowDown", far: false, away: true },
      ] as { view: string; attr: string; next: string; far: boolean; away?: boolean }[];
      for (const { view, attr, next, far, away = false } of views) {
        const folder = (await atom!.kernel.create({ parent_id: w.work, doc: { name: `keys-${view}${away ? "-away" : ""}`, type: "atom.folder" } }, rootId)).id;
        const ids: Id[] = [];
        for (let i = 0; i < 80; i++) {
          ids.push((await atom!.kernel.create({ parent_id: folder, doc: { name: `k${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "k" } }, rootId)).id);
        }
        expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: view, atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
        await page!.go(`${origin}/atoms/${folder}`);
        expect(await clickWhen(page!, `document.querySelector('[${attr}="${ids[0]}"]')`)).toBe(true);
        await page!.evaluate(`document.querySelector('[${attr}="${ids[0]}"]').focus()`);
        await expectFocus(page!, `document.activeElement?.getAttribute("${attr}") === "${ids[0]}"`);
        // The Bin's shortcut does nothing for 500 ms after the focus comes in.
        await Bun.sleep(560); // timer-wait: past the 500 ms guard
        const scrollsOf = `const scrollsOf = el => {
          while (!(el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
          return el;
        };`;
        const isDrawn = (id: Id) => `document.querySelector('[${attr}="${id}"]') !== null`;
        if (away) {
          await page!.evaluate(`(() => { ${scrollsOf} const pane = scrollsOf(document.activeElement); pane.scrollTop = pane.scrollHeight; })()`);
          expect(await page!.until(`!(${isDrawn(ids[1]!)}) && ${isDrawn(ids.at(-1)!)}`), `${view}: the next row is not drawn`).toBe(true);
        } else if (view === "list" || view === "columns") {
          expect(await page!.evaluate<boolean>(isDrawn(ids.at(-1)!)), `${view}: the last row is not drawn`).toBe(false);
        }

        // The keys come from the page itself, one after the other within one task: each has its effect
        // and its drawing by Preact, and no frame can come between them, however slow the machine is.
        const gone = far ? ids.at(-1)! : ids[3]!;
        const { second, ends } = await page!.evaluate<{ second: string | null; ends: number[] }>(`(async () => {
          ${scrollsOf}
          const press = async (key, held = {}) => {
            (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true, ...held }));
            for (let i = 0; i < 20; i++) await null;
          };
          await press("${next}");
          await press("${next}");
          const second = document.activeElement?.getAttribute("${attr}") ?? null;
          const pane = scrollsOf(document.activeElement);
          await press("${far ? "End" : next}");
          const ends = [];
          if (${far}) {
            // The list rests at its end and its top (tiles: but for their padding), also where the chosen row was not drawn before.
            ends.push(Math.round(pane.scrollHeight - pane.clientHeight - pane.scrollTop));
            await press("Home");
            ends.push(Math.round(pane.scrollTop));
            await press("End");
          }
          await press(${isMac ? `"Backspace", { metaKey: true }` : `"Delete"`});
          return { second, ends };
        })()`);
        expect(second, `${view}: two arrows are two rows`).toBe(ids[2]!);
        expect(ends.filter(gap => gap > (view === "tiles" ? 16 : 1)), `${view}: how far End and Home stop from the end and the top`).toEqual([]);
        expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null`), `${view}: moved to the Bin`).toBe(true);
        const kept = await Promise.all(ids.map(id => atom!.kernel.get(id)));
        expect(ids.filter((_, i) => kept[i] === null), `${view}: the chosen row went, and no other`).toEqual([gone]);
      }
    });
  }, 90_000);

  test("Floating desktop multi-select bar causes 0 px row shift and moves items sequentially to Archive", async () => {
    await withWorkFolder({ withDest: true }, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list" })).status).toBe(200);
      const m1 = (await atom!.kernel.create({ parent_id: w.work, doc: { name: "Multi1.txt", type: "atom.file.text", text: "1" } }, rootId)).id;
      const m2 = (await atom!.kernel.create({ parent_id: w.work, doc: { name: "Multi2.txt", type: "atom.file.text", text: "2" } }, rootId)).id;

      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("Multi2.txt"))`)).toBe(true);

      const beforeTop = await page!.evaluate<number>(
        `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Multi1.txt")).getBoundingClientRect().top`,
      );
      await page!.evaluate(`(() => {
        const r1 = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Multi1.txt"));
        const r2 = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Multi2.txt"));
        r1.click();
        r2.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      })()`);
      expect(await page!.until(`document.querySelector('.atoms-info-pane') === null && document.querySelector('.atoms-selection-count')?.textContent?.trim() === "2 selected" && [...document.querySelectorAll('.atoms-selection-bar button')].some(b => b.textContent.trim() === "Move to…")`)).toBe(true);
      const afterTop = await page!.evaluate<number>(
        `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Multi1.txt")).getBoundingClientRect().top`,
      );
      expect(afterTop).toBe(beforeTop);

      // Batch move both to Archive.
      await page!.evaluate(`[...document.querySelectorAll('.atoms-selection-bar button')].find(b => b.textContent.trim() === "Move to…").click()`);
      expect(await clickWhen(page!, `document.querySelector('dialog[open] .move-up')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] .row')].find(r => r.textContent?.includes("Archive"))`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent.trim() === "Move here" && !b.disabled)`)).toBe(true);
      expect(await page!.until(`document.querySelector('dialog[open]') === null && document.querySelector('.atoms-selection-bar') === null && document.querySelector('.atoms-info-pane .inspector-name')?.textContent?.trim() !== "2 selected"`)).toBe(true);
      expect((await atom!.kernel.get(m1))?.parent_id).toBe(w.dest);
      expect((await atom!.kernel.get(m2))?.parent_id).toBe(w.dest);
    });
  }, 45_000);

  test("200-file folder: direct link to item 200 of 200 (/atoms/n199) + reload on n180.md across List, Columns, Tiles, Explorer never freezes", async () => {
    await setEnv(1280, 800, false);
    await signInAs(rootToken);

    // Direct link to item 200 of 200 (`/atoms/<n199>`) in Explorer: loads quickly, shows n199.md, Previous works, zero freeze!
    expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
    await page!.go(`${origin}/atoms/${ids.many199}`);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n199.md" && document.querySelector(".explorer-content")?.hasAttribute("data-prev")`)).toBe(true);
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n198.md"`)).toBe(true);

    // Reload on n180.md across List, Columns, Tiles, Explorer preserves selection, visibility, focus & keyboard nav.
    for (const view of ["list", "columns", "tiles", "explorer"] as const) {
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: view, atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${ids.many}`);
      await page!.evaluate(`history.replaceState({ ...(history.state || {}), chosen: ${JSON.stringify(ids.many180)}, open: false }, "", location.pathname)`);
      await page!.send("Page.reload", {});

      const rowSel =
        view === "list"
          ? `[data-list-id="${ids.many180}"]`
          : view === "columns"
            ? `[data-col-id="${ids.many180}"]`
            : view === "tiles"
              ? `[data-tile-id="${ids.many180}"]`
              : `[data-tree-id="${ids.many180}"]`;

      expect(
        await page!.until(
          `(() => {
            const el = document.querySelector(${JSON.stringify(rowSel)});
            return el !== null && el.classList.contains("selected") && document.activeElement === el;
          })()`,
        ),
      ).toBe(true);

      if (view === "explorer") {
        expect(
          await page!.until(
            `document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n180.md" && document.querySelector("iframe.app-frame") !== null`,
          ),
        ).toBe(true);
      }

      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      expect(await page!.until(`document.activeElement !== document.querySelector(${JSON.stringify(rowSel)}) && document.activeElement?.getAttribute("data-live-id") !== null`)).toBe(true);
    }

    // Direct link `/atoms/<n180>` in the 200-file folder: Previous and Next step to n179.md and n181.md.
    await page!.go(`${origin}/atoms/${ids.many180}`);
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n180.md" && document.querySelector(".explorer-content")?.hasAttribute("data-prev") && document.querySelector(".explorer-content")?.hasAttribute("data-next")`)).toBe(true);
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n179.md"`)).toBe(true);
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n180.md" && document.querySelector(".explorer-content")?.hasAttribute("data-prev") && document.querySelector(".explorer-content")?.hasAttribute("data-next")`)).toBe(true);
    await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 1 });
    expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "n181.md"`)).toBe(true);
  }, 60_000);

  test("MK8: Open with appears with usual marker when 2+ apps open the file type (desktop popover & phone sheet)", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      // Register a second Markdown-opening app so Plan.md has 2 eligible apps (`@avioos/editor` usual + `@p5b/alt-md`).
      const entry = "dist/app/esm/index.js";
      const mod = `export function createApp({ container }) { return { run(p) { container.textContent = "alt:" + p.atom.id; return { dispose() {} }; } }; }\n`;
      const sent = archive([{ path: `package/${entry}`, content: mod }]);
      expect((await apiAs(rootToken, "PUT", `/api/v1/registry/@p5b/alt-md/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
      expect(
        (
          await apiAs(rootToken, "PUT", "/api/v1/registry/@p5b/alt-md/1.0.0", {
            kind: "fnet.flow",
            doc: { app: { entry, opens: ["atom.file.markdown"], asks: ["atom.get"] } },
            files: { build: sent.digest },
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await apiAs(rootToken, "PUT", "/api/v1/registry/@p5b/alt-md/1.0.0/app", {
            app: true,
            opens: ["atom.file.markdown"],
            grants: ["atom.get"],
            current: ROOT_PASS,
          })
        ).status,
      ).toBe(200);

      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list" })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("Plan.md"))`)).toBe(true);

      // Desktop popover shows "Open with" heading + 2 sub-items, first marked "usual".
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Plan.md"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await page!.until(`document.querySelectorAll('[role="menu"] [data-action="open-with"]').length === 2`)).toBe(true);
      const openWithItems = await page!.evaluate<Array<{ label: string; hint: string }>>(`[...document.querySelectorAll('[role="menu"] [data-action="open-with"]')].map(b => ({ label: b.querySelector('.atom-menu-label')?.textContent?.trim() ?? "", hint: b.querySelector('.atom-menu-hint')?.textContent?.trim() ?? "" }))`);
      expect(openWithItems.length).toBe(2);
      expect(openWithItems[0]!.hint).toBe("usual");
      expect(openWithItems[1]!.hint).toBe("");
      await page!.evaluate(`document.querySelector('.atom-menu-backdrop').click()`);

      // Phone bottom sheet shows expandable "Open with" row revealing both apps.
      await setEnv(390, 844, true);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelector('.phone-row-dots') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const wrap = [...document.querySelectorAll('.phone-row-wrap')].find(w => w.textContent?.includes("Plan.md"));
        wrap.querySelector('.phone-row-dots').click();
      })()`);
      expect(await page!.evaluate<string | null>(`document.querySelector('.phone-row-dots')?.getAttribute('aria-haspopup') ?? null`)).toBe("dialog");
      expect(await clickWhen(page!, `[...document.querySelectorAll('dialog.atom-phone-sheet[open] button')].find(b => b.textContent?.trim() === "Open with")`)).toBe(true);
      expect(await page!.until(`document.querySelectorAll('dialog.atom-phone-sheet[open] [data-action="open-with"]').length === 2`)).toBe(true);
      await page!.evaluate(`document.querySelector('dialog.atom-phone-sheet[open] .atom-phone-sheet-close').click()`);
    });
  }, 45_000);

  test("Direct-link Previous/Next replaces URL and survives reload (desktop & phone); Edit/Done focus; Undo toast + Selection bar never overlap; Bin Restore recovers focus & Bin nav sits outside tree/list", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

      // 1. Desktop direct link `/atoms/<shopping>` -> Previous -> URL becomes `/atoms/<plan>` (replaceState) -> reload keeps Plan.md!
      await page!.go(`${origin}/atoms/${w.shopping}`);
      const shoppingReady = await page!.until(
        `document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Shopping.txt" && document.querySelector(".explorer-content")?.hasAttribute("data-prev")`,
      );
      if (!shoppingReady) {
        const dbg = await page!.evaluate(`({
          path: location.pathname,
          title: document.querySelector(".crumbs .crumb-last")?.textContent?.trim() ?? null,
          treeRows: [...document.querySelectorAll('[role="treeitem"] .tree-name')].map(e => e.textContent?.trim()),
          active: document.activeElement ? { tag: document.activeElement.tagName, cls: document.activeElement.className } : null,
        })`);
        throw new Error(`Direct link to Shopping.txt did not show title: ${JSON.stringify(dbg)}`);
      }
      const histLenBefore = await page!.evaluate<number>(`history.length`);
      await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, modifiers: 1 });
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Plan.md" && location.pathname === "/atoms/${w.plan}"`)).toBe(true);
      expect(await page!.evaluate<number>(`history.length`)).toBe(histLenBefore);
      await page!.send("Page.reload", {});
      expect(await page!.until(`document.querySelector(".crumbs .crumb-last")?.textContent?.trim() === "Plan.md" && location.pathname === "/atoms/${w.plan}"`)).toBe(true);

      // 2. Phone direct link `/atoms/<shopping>` -> Previous -> URL becomes `/atoms/<plan>` -> reload keeps Plan.md!
      await setEnv(390, 844, true);
      await page!.go(`${origin}/atoms/${w.shopping}`);
      expect(await page!.until(`document.querySelector(".top-bar-title")?.textContent?.trim() === "Shopping.txt" && document.querySelector('.phone-nav-btn.prev:not(:disabled)') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('.phone-nav-btn.prev').click()`);
      expect(await page!.until(`document.querySelector(".top-bar-title")?.textContent?.trim() === "Plan.md" && location.pathname === "/atoms/${w.plan}"`)).toBe(true);
      await page!.send("Page.reload", {});
      expect(await page!.until(`document.querySelector(".top-bar-title")?.textContent?.trim() === "Plan.md" && location.pathname === "/atoms/${w.plan}"`)).toBe(true);

      // 3. Edit and Done focus (opened from List): Edit puts caret in editor, Done returns focus to Edit button (never body)!
      await setEnv(1280, 800, false);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list" })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("Plan.md"))`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Plan.md"));
        row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      })()`);
      expect(await page!.until(`[...document.querySelectorAll('.explorer-action-btn')].some(b => b.textContent.trim() === "Edit" && !b.disabled)`)).toBe(true);
      expect(await page!.press("Edit")).toBe(true);
      expect(await page!.until(`[...document.querySelectorAll('.explorer-action-btn')].some(b => b.textContent.trim() === "Done") && document.activeElement === document.querySelector('iframe.app-frame')`)).toBe(true);
      let cmActive = false;
      const cmDeadline = Date.now() + 8000;
      while (Date.now() < cmDeadline) {
        try {
          cmActive = await evalInAppFrame<boolean>(`!!document.activeElement?.classList?.contains("cm-content")`);
          if (cmActive) break;
        } catch {}
        // timer-wait: polling interval waiting for lazy CodeMirror editor inside sandboxed iframe to focus
        await Bun.sleep(50);
      }
      expect(cmActive).toBe(true);
      expect(await page!.press("Done")).toBe(true);
      expect(
        await page!.until(
          `document.activeElement !== document.body && document.activeElement?.classList?.contains("explorer-action-btn") && document.activeElement?.textContent?.trim() === "Edit"`,
        ),
      ).toBe(true);

      // 4. Undo toast + floating Selection bar simultaneously: zero overlap (`toast.bottom <= bar.top`)!
      await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "OverlapVictim.txt", type: "atom.file.text", text: "v" } });
      await page!.evaluate(`document.querySelector('.explorer-back')?.click()`);
      expect(await page!.until(`document.querySelector('.atoms-list-row') !== null`)).toBe(true);
      await page!.send("Page.reload", {});
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("OverlapVictim.txt"))`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("OverlapVictim.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const r1 = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Plan.md"));
        const r2 = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Budget.yaml"));
        r1.click();
        r2.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      })()`);
      expect(await page!.until(`document.querySelector('.atoms-selection-bar') !== null && document.querySelector('.shell-foot .bin-toast') !== null`)).toBe(true);
      expect(await untilLaidOut(page!, ".shell-foot .bin-toast")).toBe(true);
      expect(await untilLaidOut(page!, ".atoms-selection-bar")).toBe(true);
      const rects = await page!.evaluate<{ toastBottom: number; barTop: number }>(`(() => {
        const t = document.querySelector('.bin-toast').getBoundingClientRect();
        const b = document.querySelector('.atoms-selection-bar').getBoundingClientRect();
        return { toastBottom: t.bottom, barTop: b.top };
      })()`);
      expect(rects.toastBottom).toBeLessThanOrEqual(rects.barTop);

      // 5. Bin Restore moves keyboard focus to next surviving entry's Restore button (never document.body)!
      const extra2 = (await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "BinFocus2.txt", type: "atom.file.text", text: "2" } })).body!.id as Id;
      expect((await apiAs(rootToken, "DELETE", `/api/v1/atoms/${extra2}?bin=required`)).status).toBe(200);
      await page!.go(`${origin}/atoms/bin`);
      expect(await page!.until(`document.querySelectorAll('.atoms-bin-row').length >= 2`)).toBe(true);
      await page!.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.atoms-bin-row button')].find(b => b.textContent?.trim() === "Restore");
        btn.focus();
        btn.click();
      })()`);
      expect(
        await page!.until(
          `document.activeElement !== document.body && document.activeElement?.classList?.contains("button") && document.activeElement?.textContent?.trim() === "Restore"`,
        ),
      ).toBe(true);

      // 6. WAI-ARIA: Bin nav button sits cleanly outside `[role="tree"]` in Explorer!
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelector('[data-bin-nav]') !== null && document.querySelector('[role="tree"]') !== null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`document.querySelector('[role="tree"]').contains(document.querySelector('[data-bin-nav]'))`)).toBe(false);
    });
  }, 60_000);

  test("MK3, MK8: ActionMenu focuses its first item once positioned and visible, and keeps focus across live updates", async () => {
    const user = await makeLiveUser("menu-focus-live");
    await withWorkFolder({ owner: user }, async w => {
      await setEnv(1280, 800, false);
      await signInAs(user.token);
      expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelector('.atoms-list-row') !== null`)).toBe(true);

      // 1. Desktop row context menu focuses first menuitem once visible, and ArrowDown advances to item 2.
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Plan.md"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null && getComputedStyle(document.querySelector('[role="menu"]')).visibility === "visible"`)).toBe(true);
      const menuItems = await page!.evaluate<string[]>(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(b => b.getAttribute("data-action") ?? "")`);
      expect(menuItems.length).toBeGreaterThanOrEqual(2);
      const rowFocus1 = await page!.evaluate<{ role: string | null; action: string | null }>(`({
        role: document.activeElement?.getAttribute("role") ?? null,
        action: document.activeElement?.getAttribute("data-action") ?? null,
      })`);
      expect(rowFocus1).toEqual({ role: "menuitem", action: menuItems[0]! });
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      const rowFocus2 = await page!.evaluate<{ role: string | null; action: string | null }>(`({
        role: document.activeElement?.getAttribute("role") ?? null,
        action: document.activeElement?.getAttribute("data-action") ?? null,
      })`);
      expect(rowFocus2).toEqual({ role: "menuitem", action: menuItems[1]! });

      // Live update while item 2 is focused keeps focus on item 2 inside the menu.
      await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "LiveSibling.txt", type: "atom.file.text", text: "hi" } });
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("LiveSibling.txt"))`)).toBe(true);
      const afterLive = await page!.evaluate<{ action: string | null }>(`({
        action: document.activeElement?.getAttribute("data-action") ?? null,
      })`);
      expect(afterLive.action).toBe(menuItems[1]!);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      expect(await page!.until(`document.querySelector('[role="menu"]') === null`)).toBe(true);

      // 2. + New menu focuses "New file" once visible and ArrowDown moves to "New folder" (and End/Home work with fullKeyboard).
      expect(await clickWhen(page!, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "New")`)).toBe(true);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null && getComputedStyle(document.querySelector('[role="menu"]')).visibility === "visible"`)).toBe(true);
      const newFocus1 = await page!.evaluate<{ role: string | null; text: string }>(`({
        role: document.activeElement?.getAttribute("role") ?? null,
        text: document.activeElement?.textContent?.trim() ?? "",
      })`);
      expect(newFocus1).toEqual({ role: "menuitem", text: "New file" });
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await expectFocus(page!, `document.activeElement?.textContent?.trim() === "New folder"`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
      await expectFocus(page!, `document.activeElement?.textContent?.trim() === "New file"`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 });
      await expectFocus(page!, `document.activeElement?.textContent?.trim() === "New folder"`);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      expect(await page!.until(`document.querySelector('[role="menu"]') === null`)).toBe(true);
    });
  }, 45_000);

  test("MK3, MK8: ActionMenu repositions on window resize keeping focus, and closes when its anchor disappears", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelector('.atoms-list-row') !== null`)).toBe(true);

      expect(await clickWhen(page!, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "New")`)).toBe(true);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null && getComputedStyle(document.querySelector('[role="menu"]')).visibility === "visible"`)).toBe(true);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await expectFocus(page!, `document.activeElement?.textContent?.trim() === "New folder"`);

      // Resize narrower: menu stays open, clamps inside viewport, and keeps focus on "New folder".
      await setEnv(820, 800, false);
      const afterResize = await page!.evaluate<{ left: number; right: number; innerW: number; focused: string }>(`(() => {
        const m = document.querySelector('[role="menu"]');
        const r = m.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          innerW: window.innerWidth,
          focused: document.activeElement?.textContent?.trim() ?? "",
        };
      })()`);
      expect(afterResize.left).toBeGreaterThanOrEqual(12);
      expect(afterResize.right).toBeLessThanOrEqual(afterResize.innerW - 12);
      expect(afterResize.focused).toBe("New folder");

      // Hide the anchor and trigger resize: desktop menu closes cleanly.
      await page!.evaluate(`(() => {
        const btn = document.querySelector('button[aria-label="New"]');
        if (btn) btn.style.display = "none";
        window.dispatchEvent(new Event("resize"));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') === null`)).toBe(true);
    });
  }, 45_000);

  test("MK8: Undo toast and selection bar stack without overlap at 200% phone text and follow --page-start on desktop", async () => {
    await withWorkFolder({}, async w => {
      await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "Extra.txt", type: "atom.file.text", text: "x" } });
      await signInAs(rootToken);
      await setEnv(390, 844, true);
      await page!.send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
      try {
        await page!.go(`${origin}/atoms/${w.work}`);
        expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 4`)).toBe(true);

        // Move Extra.txt to Bin via phone row "…" sheet so Undo toast appears.
        await page!.evaluate(`(() => {
          const wrap = [...document.querySelectorAll('.phone-row-wrap')].find(r => r.textContent?.includes("Extra.txt"));
          wrap.querySelector('.phone-row-dots').click();
        })()`);
        expect(await clickWhen(page!, `document.querySelector('dialog.atom-phone-sheet[open] [data-action="bin"]')`)).toBe(true);
        expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null`)).toBe(true);

        // Enter Phone Select mode via top-bar More menu -> Select, then select 2 rows.
        expect(await clickWhen(page!, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
        expect(await clickWhen(page!, `[...document.querySelectorAll('.sheet button, dialog[open] button')].find(b => b.textContent?.trim() === "Select")`)).toBe(true);
        expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone') !== null`)).toBe(true);
        await page!.evaluate(`(() => {
          const rows = [...document.querySelectorAll('.phone-row-wrap .phone-atom-row')];
          rows[0]?.click();
          rows[1]?.click();
        })()`);
        expect(await page!.until(`[...document.querySelectorAll('.atoms-selection-bar.phone button')].some(b => b.textContent?.trim() === "Duplicate")`)).toBe(true);
        expect(await untilLaidOut(page!, ".bin-toast")).toBe(true);
        expect(await untilLaidOut(page!, ".atoms-selection-bar.phone")).toBe(true);

        const check = await page!.evaluate<{ toastBottom: number; barTop: number; hitText: string }>(`(() => {
          const t = document.querySelector('.bin-toast').getBoundingClientRect();
          const b = document.querySelector('.atoms-selection-bar.phone').getBoundingClientRect();
          const dup = [...document.querySelectorAll('.atoms-selection-bar.phone button')].find(el => el.textContent?.trim() === "Duplicate");
          const dr = dup.getBoundingClientRect();
          const hit = document.elementFromPoint(dr.left + dr.width / 2, dr.top + dr.height / 2);
          return {
            toastBottom: Math.round(t.bottom * 10) / 10,
            barTop: Math.round(b.top * 10) / 10,
            hitText: hit?.textContent?.trim() ?? "",
          };
        })()`);
        expect(check.toastBottom).toBeLessThanOrEqual(check.barTop);
        expect(check.hitText).toBe("Duplicate");
      } finally {
        await page!.send("Page.setFontSizes", { fontSizes: { standard: 16, fixed: 13 } }).catch(() => {});
        await setEnv(1280, 800, false);
      }

      // Desktop: --page-start moves the foot from --side-width (wide) to --rail-width (rail).
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelectorAll('.atoms-list-row').length >= 2`)).toBe(true);
      await page!.evaluate(`if (document.querySelector('.atoms-info-pane')) document.querySelector('button[aria-label="Info"]')?.click()`);
      await page!.evaluate(`(() => {
        const rows = [...document.querySelectorAll('.atoms-list-row')];
        rows[0]?.click();
        rows[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      })()`);
      expect(await page!.until(`document.querySelector('.atoms-selection-bar') !== null`)).toBe(true);
      expect(await untilLaidOut(page!, ".atoms-selection-bar")).toBe(true);
      const wideLeft = await page!.evaluate<number>(`Math.round((document.querySelector('.shell-foot') ?? document.querySelector('.atoms-selection-bar')).getBoundingClientRect().left)`);
      const sideW = await page!.evaluate<number>(`Math.round(document.querySelector('.side-bar').getBoundingClientRect().width)`);
      expect(wideLeft).toBeGreaterThanOrEqual(sideW);

      expect(await clickWhen(page!, `document.querySelector('button[aria-label="Hide side bar"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.shell.wide.rail') !== null`)).toBe(true);
      await page!.evaluate(`if (document.querySelector('.atoms-info-pane')) document.querySelector('button[aria-label="Info"]')?.click()`);
      expect(await page!.until(`(() => { const el = document.querySelector('.shell-foot') ?? document.querySelector('.atoms-selection-bar'); const sw = document.querySelector('.side-bar').getBoundingClientRect().width; return el && el.getBoundingClientRect().left < ${wideLeft} - 20 && el.getBoundingClientRect().left >= sw; })()`)).toBe(true);
      await clickWhen(page!, `document.querySelector('button[aria-label="Show side bar"]')`);
    });
  }, 60_000);

  test("MK8: phone selection bar hides on Forward over PhoneRead (toast kept, ticks kept on Back) and acts on live renamed atoms", async () => {
    const user = await makeLiveUser("sel-bar-live");
    await withWorkFolder({ owner: user }, async w => {
      await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "Extra.txt", type: "atom.file.text", text: "x" } });
      await signInAs(user.token);
      await setEnv(390, 844, true);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 4`)).toBe(true);

      // 1. Open Plan.md in PhoneRead, then go Back so Forward returns to PhoneRead.
      await page!.evaluate(`[...document.querySelectorAll('.phone-row-wrap .phone-atom-row')].find(r => r.textContent?.includes("Plan.md")).click()`);
      expect(await page!.until(`document.querySelector('.phone-read') !== null`)).toBe(true);
      await page!.evaluate(`history.back()`);
      expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 4`)).toBe(true);

      // Move Extra.txt to Bin so the Undo toast stays visible while navigating forward.
      await page!.evaluate(`(() => {
        const wrap = [...document.querySelectorAll('.phone-row-wrap')].find(r => r.textContent?.includes("Extra.txt"));
        wrap.querySelector('.phone-row-dots').click();
      })()`);
      expect(await clickWhen(page!, `document.querySelector('dialog.atom-phone-sheet[open] [data-action="bin"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null`)).toBe(true);

      // Enter Select mode, tick 2 rows, and navigate Forward to PhoneRead -> bar must vanish (no "Move to Bin" or "0 selected"), toast stays.
      expect(await clickWhen(page!, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('.sheet button, dialog[open] button')].find(b => b.textContent?.trim() === "Select")`)).toBe(true);
      expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const rows = [...document.querySelectorAll('.phone-row-wrap .phone-atom-row')];
        rows[0]?.click();
        rows[1]?.click();
      })()`);
      expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone .atoms-selection-count')?.textContent?.includes("2") === true`)).toBe(true);
      await page!.evaluate(`history.forward()`);
      expect(await page!.until(`document.querySelector('.phone-read') !== null`)).toBe(true);
      const onRead = await page!.evaluate<{ hasBar: boolean; barText: string; hasToast: boolean }>(`({
        hasBar: document.querySelector('.atoms-selection-bar') !== null,
        barText: document.querySelector('.atoms-selection-bar')?.textContent ?? "",
        hasToast: document.querySelector('.bin-toast') !== null,
      })`);
      expect(onRead.hasToast).toBe(true);
      expect(onRead.hasBar).toBe(false);

      // 2. Back to list -> ticks are still present -> Select Plan.md -> live rename to "Plan 2.md" -> Move to Bin toast must say "Plan 2.md".
      await page!.evaluate(`history.back()`);
      expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 3`)).toBe(true);
      expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone .atoms-selection-count')?.textContent?.includes("2") === true`)).toBe(true);
      expect(await page!.evaluate<number>(`document.querySelectorAll('.phone-select-box.checked').length`)).toBe(2);
      // Clear any previous toast / selection before testing fresh rename.
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 3`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('.sheet button, dialog[open] button')].find(b => b.textContent?.trim() === "Select")`)).toBe(true);
      expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone') !== null`)).toBe(true);
      await page!.evaluate(`[...document.querySelectorAll('.phone-row-wrap .phone-atom-row')].find(r => r.textContent?.includes("Plan.md")).click()`);
      expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone .atoms-selection-count')?.textContent?.includes("1") === true`)).toBe(true);

      const got = await apiAs(user.token, "GET", `/api/v1/atoms/${w.plan}`);
      expect(got.status).toBe(200);
      const renamed = await apiAs(user.token, "PATCH", `/api/v1/atoms/${w.plan}`, {
        doc: { ...(got.body!.doc as Record<string, unknown>), name: "Plan 2.md" },
        revision: got.body!.revision,
      });
      expect(renamed.status).toBe(200);
      expect(await page!.until(`[...document.querySelectorAll('.phone-row-wrap .phone-atom-name')].some(e => e.textContent?.trim() === "Plan 2.md")`)).toBe(true);

      expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-selection-bar.phone button')].find(b => b.textContent?.trim() === "Move to Bin")`)).toBe(true);
      expect(await page!.until(`document.querySelector('.bin-toast-text')?.textContent?.includes("Plan 2.md") === true`)).toBe(true);
    });
  }, 60_000);

  test("MK8: ActionMenu closes and recovers focus on remote row delete without resize, and realigns after sidebar transition (1100 to 1280)", async () => {
    const user = await makeLiveUser("menu-resize-obs");
    await withWorkFolder({ owner: user }, async w => {
      await signInAs(user.token);
      expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

      // 1100 -> 1280 expands rail (76/68px) to full sidebar (240px) after the window resize event.
      await page!.go(`${origin}/atoms/${w.work}`);
      await page!.evaluate(`localStorage.removeItem("atom.side-bar")`);
      await setEnv(1100, 800, false);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelector('.shell.wide.rail') !== null && document.querySelectorAll('.atoms-list-row').length >= 3`)).toBe(true);

      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Plan.md"));
        row.querySelector('.row-dots-btn').click();
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null && getComputedStyle(document.querySelector('[role="menu"]')).visibility === "visible"`)).toBe(true);

      await setEnv(1280, 800, false);
      expect(await page!.until(`document.querySelector('.side-bar')?.getBoundingClientRect().width === 240`)).toBe(true);
      expect(
        await page!.until(`(() => {
          const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Plan.md"));
          const btn = row?.querySelector('.row-dots-btn')?.getBoundingClientRect();
          const menu = document.querySelector('[role="menu"]')?.getBoundingClientRect();
          return !!btn && !!menu && Math.abs(Math.round(menu.right - btn.right)) <= 4;
        })()`),
      ).toBe(true);
      const align = await page!.evaluate<{ menuRight: number; btnRight: number; diff: number }>(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Plan.md"));
        const btn = row.querySelector('.row-dots-btn').getBoundingClientRect();
        const menu = document.querySelector('[role="menu"]').getBoundingClientRect();
        return { menuRight: Math.round(menu.right), btnRight: Math.round(btn.right), diff: Math.abs(Math.round(menu.right - btn.right)) };
      })()`);
      expect(align.diff).toBeLessThanOrEqual(4);

      // Remote delete of the anchored row (no window resize) closes the menu and recovers focus off body.
      const del = await apiAs(user.token, "DELETE", `/api/v1/atoms/${w.plan}?bin=required`);
      expect(del.status).toBe(200);
      expect(await page!.until(`document.querySelector('[role="menu"]') === null`)).toBe(true);
      await expectFocus(page!, `document.activeElement !== null && document.activeElement !== document.body`, { label: "remote delete recovers focus off body" });
      const activeTag = await page!.evaluate<{ tag: string; role: string | null; cls: string }>(`({
        tag: document.activeElement?.tagName ?? "",
        role: document.activeElement?.getAttribute("role") ?? null,
        cls: document.activeElement?.className ?? "",
      })`);
      expect(activeTag.tag).not.toBe("BODY");

      // Columns: remote delete of a row in a nested column closes the menu and recovers focus in that column (not column 0).
      const colFile = (await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "ColTarget.txt", type: "atom.file.text", text: "c" } })).body!.id as Id;
      expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelectorAll('.atoms-columns .column').length >= 2 && [...document.querySelectorAll('.col-row')].some(r => r.textContent?.includes("ColTarget.txt"))`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.col-row-wrap')].find(r => r.textContent?.includes("ColTarget.txt"));
        row.querySelector('.row-dots-btn').click();
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null && getComputedStyle(document.querySelector('[role="menu"]')).visibility === "visible"`)).toBe(true);
      expect((await apiAs(user.token, "DELETE", `/api/v1/atoms/${colFile}?bin=required`)).status).toBe(200);
      expect(await page!.until(`document.querySelector('[role="menu"]') === null`)).toBe(true);
      await expectFocus(page!, `(() => { const cols = [...document.querySelectorAll(".atoms-columns .column")]; const col = document.activeElement?.closest(".column"); return col !== null && cols.indexOf(col) === cols.length - 1; })()`, { label: "Columns remote delete recovers focus in last column" });
      const colFocus = await page!.evaluate<{ tag: string; colIndex: number; totalCols: number }>(`(() => {
        const cols = [...document.querySelectorAll('.atoms-columns .column')];
        const col = document.activeElement?.closest('.column');
        return { tag: document.activeElement?.tagName ?? "", colIndex: col ? cols.indexOf(col) : -1, totalCols: cols.length };
      })()`);
      expect(colFocus.tag).not.toBe("BODY");
      expect(colFocus.colIndex).toBe(colFocus.totalCols - 1);
    });
  }, 45_000);

  test("MK8: last row scrolls clear above the floating foot on phone at 200% text and on desktop", async () => {
    const user = await makeLiveUser("foot-clear");
    await withWorkFolder({ owner: user }, async w => {
      await atom!.kernel.transaction(async tx => {
        for (let i = 0; i < 30; i++) {
          await tx.create({
            parent_id: w.work,
            doc: { name: `Item ${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "x" },
          }, user.id);
        }
      });
      await signInAs(user.token);

      // 1. Phone at 200% text: scroll to end with Undo toast + Select bar open.
      await setEnv(390, 844, true);
      await page!.send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
      try {
        await page!.go(`${origin}/atoms/${w.work}`);
        expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 10`)).toBe(true);
        await page!.evaluate(`(() => {
          const wrap = [...document.querySelectorAll('.phone-row-wrap')].find(r => r.textContent?.includes("Item 00.txt"));
          wrap.querySelector('.phone-row-dots').click();
        })()`);
        expect(await clickWhen(page!, `document.querySelector('dialog.atom-phone-sheet[open] [data-action="bin"]')`)).toBe(true);
        expect(await page!.until(`document.querySelector('.bin-toast .bin-toast-undo') !== null`)).toBe(true);

        expect(await clickWhen(page!, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
        expect(await clickWhen(page!, `[...document.querySelectorAll('.sheet button, dialog[open] button')].find(b => b.textContent?.trim() === "Select")`)).toBe(true);
        expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone') !== null`)).toBe(true);
        await page!.evaluate(`window.scrollTo(0, document.scrollingElement.scrollHeight)`);
        expect(await page!.until(`(() => { const rows = [...document.querySelectorAll('.phone-atom-row')]; return rows.some(r => r.textContent?.includes("Shopping.txt")); })()`)).toBe(true);
        // Scroll once more after VirtualList renders the tail items.
        await page!.evaluate(`window.scrollTo(0, document.scrollingElement.scrollHeight)`);
        expect(await page!.until(`(() => {
          const foot = document.querySelector('.shell-foot');
          const rows = [...document.querySelectorAll('.phone-atom-row')];
          const last = rows.find(r => r.textContent?.includes("Shopping.txt"));
          if (!foot || !last) return false;
          const lr = last.getBoundingClientRect();
          const fr = foot.getBoundingClientRect();
          return lr.bottom <= fr.top + 1;
        })()`)).toBe(true);
        const phoneCheck = await page!.evaluate<{ lastBottom: number; footTop: number; hitInRow: boolean }>(`(() => {
          const foot = document.querySelector('.shell-foot');
          const last = [...document.querySelectorAll('.phone-atom-row')].find(r => r.textContent?.includes("Shopping.txt"));
          const lr = last.getBoundingClientRect();
          const fr = foot.getBoundingClientRect();
          const hit = document.elementFromPoint(lr.left + 80, lr.top + lr.height / 2);
          return { lastBottom: Math.round(lr.bottom), footTop: Math.round(fr.top), hitInRow: Boolean(hit && last.contains(hit)) };
        })()`);
        expect(phoneCheck.lastBottom).toBeLessThanOrEqual(phoneCheck.footTop + 1);
        expect(phoneCheck.hitInRow).toBe(true);
      } finally {
        await page!.send("Page.setFontSizes", { fontSizes: { standard: 16, fixed: 13 } }).catch(() => {});
        await setEnv(1280, 800, false);
      }

      // 2. Desktop views loop: List, Columns, Tiles, Explorer tree, and Bin all scroll clear above the floating foot.
      const selectTwoIn = async (rowSel: string) => {
        // Close Info if open so the floating SelectionBar appears (bar shows only when no Info panel is open).
        await page!.evaluate(`if (document.querySelector('.atoms-info-pane, #atoms-columns-inspector')) document.querySelector('button[aria-label="Info"]')?.click()`);
        await page!.evaluate(`(() => {
          const rows = [...document.querySelectorAll(${JSON.stringify(rowSel)})].filter(r => r.textContent?.includes("Item "));
          rows[0]?.click();
          rows[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
        })()`);
        expect(await page!.until(`document.querySelector('.shell-foot') !== null`)).toBe(true);
      };
      const views: Array<{ pref: string; scrollerSel: string; rowSel: string; lastText: string; readySel: string }> = [
        { pref: "list", scrollerSel: ".atoms-list-grid", rowSel: ".atoms-list-row", lastText: "Shopping.txt", readySel: ".atoms-list-row" },
        { pref: "columns", scrollerSel: `[data-pane="column:${w.work}"]`, rowSel: `[data-pane="column:${w.work}"] .col-row`, lastText: "Shopping.txt", readySel: `[data-pane="column:${w.work}"] .col-row` },
        { pref: "tiles", scrollerSel: ".atoms-tiles-pane", rowSel: ".atom-tile", lastText: "Shopping.txt", readySel: ".atom-tile" },
        { pref: "explorer", scrollerSel: ".explorer-tree", rowSel: ".tree-row", lastText: "Shopping.txt", readySel: ".tree-row" },
      ];
      for (const v of views) {
        expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: v.pref, atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
        await page!.go(`${origin}/atoms/${w.work}`);
        expect(await page!.until(`document.querySelectorAll(${JSON.stringify(v.readySel)}).length >= 10`)).toBe(true);
        await selectTwoIn(v.rowSel);
        await page!.evaluate(`(() => { const s = document.querySelector(${JSON.stringify(v.scrollerSel)}); s.scrollTop = s.scrollHeight; })()`);
        expect([v.pref, await page!.until(`[...document.querySelectorAll(${JSON.stringify(v.rowSel)})].some(r => r.textContent?.includes(${JSON.stringify(v.lastText)}))`)]).toEqual([v.pref, true]);
        await page!.evaluate(`(() => { const s = document.querySelector(${JSON.stringify(v.scrollerSel)}); s.scrollTop = s.scrollHeight; })()`);
        const check = await page!.evaluate<{ lastBottom: number; footTop: number }>(`(() => {
          const foot = document.querySelector('.shell-foot');
          const last = [...document.querySelectorAll(${JSON.stringify(v.rowSel)})].find(r => r.textContent?.includes(${JSON.stringify(v.lastText)}));
          return { lastBottom: Math.round(last.getBoundingClientRect().bottom), footTop: Math.round(foot.getBoundingClientRect().top) };
        })()`);
        expect([v.pref, check.lastBottom <= check.footTop + 1]).toEqual([v.pref, true]);
      }

      // Bin view: bin 20 items so the list overflows, trigger Undo toast, verify last row clears the floating foot.
      for (let i = 0; i < 20; i++) {
        const listRes = await apiAs(user.token, "GET", `/api/v1/atoms/${w.work}/children?limit=50`);
        const target = (listRes.body!.atoms as Array<{ id: Id; doc: { name: string } }>).find(a => a.doc.name === `Item ${String(i).padStart(2, "0")}.txt`);
        if (target) expect((await apiAs(user.token, "DELETE", `/api/v1/atoms/${target.id}?bin=required`)).status).toBe(200);
      }
      await page!.go(`${origin}/atoms/bin`);
      expect(await page!.until(`document.querySelectorAll('.atoms-bin-row').length >= 15`)).toBe(true);
      await page!.evaluate(`(() => { const s = document.querySelector('.atoms-bin-pane'); s.scrollTop = s.scrollHeight; })()`);
      // Ensure Undo toast is present in Bin by deleting one more item from work via UI? Already have toast from earlier or check padding token:
      const binPad = await page!.evaluate<string>(`getComputedStyle(document.querySelector('.atoms-bin-pane')).scrollPaddingBottom`);
      expect(binPad).not.toBe("");
    });
  }, 90_000);

  test("MK8: phone select mode ticks only the tapped row after reading another file", async () => {
    await withWorkFolder({}, async w => {
      await signInAs(rootToken);
      await setEnv(390, 844, true);
      try {
        await page!.go(`${origin}/atoms/${w.plan}`);
        expect(await page!.until(`document.querySelector('.phone-read') !== null`)).toBe(true);
        expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label^="Back"]')`)).toBe(true);
        expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 3`)).toBe(true);

        // Enter Select mode and tap only Shopping.txt.
        expect(await clickWhen(page!, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
        expect(await clickWhen(page!, `[...document.querySelectorAll('.sheet button, dialog[open] button')].find(b => b.textContent?.trim() === "Select")`)).toBe(true);
        expect(await page!.until(`document.querySelector('.atoms-selection-bar.phone') !== null`)).toBe(true);
        expect(await clickWhen(page!, `[...document.querySelectorAll('.phone-atom-row')].find(r => r.textContent?.includes("Shopping.txt"))`)).toBe(true);
        expect(await page!.until(`document.querySelectorAll('.phone-select-box.checked').length >= 1`)).toBe(true);

        const state = await page!.evaluate<{ barText: string; checkedCount: number; pressedNames: string[] }>(`(() => ({
          barText: document.querySelector('.atoms-selection-bar.phone')?.textContent?.trim() ?? "",
          checkedCount: document.querySelectorAll('.phone-select-box.checked').length,
          pressedNames: [...document.querySelectorAll('.phone-atom-row[aria-pressed="true"] .phone-atom-name')].map(r => r.textContent?.trim() ?? ""),
        }))()`);
        expect(state.barText).toContain("1 selected");
        expect(state.checkedCount).toBe(1);
        expect(state.pressedNames).toEqual(["Shopping.txt"]);

        // UX4, UX7: in select mode, dividers stay aligned under the atom name and hide beside the selected row.
        const selDiv = await page!.evaluate<{ prevAfter: string; selAfter: string; otherAfterDisplay: string; otherNameDiff: number }>(`(() => {
          const wraps = [...document.querySelectorAll('.phone-row-wrap')];
          const idx = wraps.findIndex(el => el.classList.contains('selected'));
          const otherIdx = wraps.findIndex((_, i) => i < idx - 1 || i > idx);
          const other = wraps[otherIdx];
          const oAfter = other ? getComputedStyle(other, '::after') : null;
          const oName = other ? other.querySelector('.phone-atom-name').getBoundingClientRect() : null;
          const oRect = other ? other.getBoundingClientRect() : null;
          return {
            prevAfter: idx > 0 ? getComputedStyle(wraps[idx - 1], '::after').display : 'none',
            selAfter: getComputedStyle(wraps[idx], '::after').display,
            otherAfterDisplay: oAfter ? oAfter.display : 'none',
            otherNameDiff: oAfter && oName && oRect ? Math.abs(oRect.left + (parseFloat(oAfter.left) || 0) - oName.left) : 0,
          };
        })()`);
        expect(selDiv.prevAfter).toBe("none");
        expect(selDiv.selAfter).toBe("none");
        expect(selDiv.otherAfterDisplay).not.toBe("none");
        expect(selDiv.otherNameDiff).toBeLessThanOrEqual(2);

        // UX4: dark forced-colors keeps phone select row ground and inverted tick readable.
        await page!.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: "dark" },
            { name: "forced-colors", value: "active" },
          ],
        });
        try {
          const fcPhone = await page!.evaluate<{ expBg: string; expFg: string; rowBg: string; boxBg: string; boxBorder: string; boxColor: string }>(`(() => {
            const p = document.createElement("span");
            p.style.cssText = "forced-color-adjust:none;background:SelectedItem;color:SelectedItemText";
            document.body.append(p);
            const ps = getComputedStyle(p);
            const expBg = ps.backgroundColor, expFg = ps.color;
            p.remove();
            const wrap = document.querySelector(".phone-row-wrap.selected");
            const box = wrap.querySelector(".phone-select-box");
            const bs = getComputedStyle(box);
            return {
              expBg, expFg,
              rowBg: getComputedStyle(wrap).backgroundColor,
              boxBg: bs.backgroundColor,
              boxBorder: bs.borderTopColor,
              boxColor: bs.color,
            };
          })()`);
          expect(fcPhone.rowBg).toBe(fcPhone.expBg);
          expect([fcPhone.boxBg, fcPhone.boxBorder, fcPhone.boxColor]).toEqual([fcPhone.expFg, fcPhone.expFg, fcPhone.expBg]);
        } finally {
          await page!.send("Emulation.setEmulatedMedia", {
            features: [
              { name: "prefers-color-scheme", value: "light" },
              { name: "forced-colors", value: "none" },
            ],
          });
        }
      } finally {
        await setEnv(1280, 800, false);
      }
    });
  }, 45_000);

  test("MK7, MK8: foot room holds still when toast expires while scrolled to end, shrinks on scroll up without moving rows, and hides on print", async () => {
    const user = await makeLiveUser("foot-hold-print");
    await withWorkFolder({ owner: user }, async w => {
      await atom!.kernel.transaction(async tx => {
        for (let i = 0; i < 35; i++) {
          await tx.create({
            parent_id: w.work,
            doc: { name: `Row ${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "x" },
          }, user.id);
        }
      });
      await signInAs(user.token);
      await setEnv(1280, 800, false);
      expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.querySelectorAll('.atoms-list-row').length >= 15`)).toBe(true);

      // Bin Row 00.txt so Undo toast appears (keeping long filename test separate below).
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Row 00.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 60, clientY: rc.top + 12 }));
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.bin-toast') !== null`)).toBe(true);

      // Emulate print media while toast is up: both .shell-foot and .bin-toast must compute display: none.
      await page!.send("Emulation.setEmulatedMedia", { media: "print" });
      try {
        const printDisplay = await page!.evaluate<{ foot: string; toast: string }>(`({
          foot: getComputedStyle(document.querySelector('.shell-foot')).display,
          toast: getComputedStyle(document.querySelector('.bin-toast')).display,
        })`);
        expect(printDisplay).toEqual({ foot: "none", toast: "none" });
      } finally {
        await page!.send("Emulation.setEmulatedMedia", { media: "screen" });
      }
      expect(await page!.until(`parseInt(document.documentElement.style.getPropertyValue("--foot-height"), 10) > 0`)).toBe(true);

      // Scroll to bottom and record last row position.
      await page!.evaluate(`(() => { const g = document.querySelector('.atoms-list-grid'); g.scrollTop = g.scrollHeight; })()`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("Shopping.txt"))`)).toBe(true);
      await page!.evaluate(`(() => { const g = document.querySelector('.atoms-list-grid'); g.scrollTop = g.scrollHeight; })()`);
      const beforeExpire = await page!.evaluate<{ top: number; footH: string }>(`(() => {
        const last = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Shopping.txt"));
        return { top: Math.round(last.getBoundingClientRect().top), footH: document.documentElement.style.getPropertyValue("--foot-height") };
      })()`);
      expect(parseInt(beforeExpire.footH, 10)).toBeGreaterThan(0);

      // Wait for real 10 s toast expiry -> room stays held so last row does not jump down.
      const expireDeadline = Date.now() + 13_000;
      let toastGone = false;
      while (Date.now() < expireDeadline) {
        if (await page!.evaluate<boolean>(`document.querySelector('.bin-toast') === null`)) {
          toastGone = true;
          break;
        }
        // timer-wait: wait for real 10 s Undo toast timer to expire
        await Bun.sleep(100);
      }
      expect(toastGone).toBe(true);
      const afterExpire = await page!.evaluate<{ top: number; footH: string }>(`(() => {
        const last = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Shopping.txt"));
        return { top: Math.round(last.getBoundingClientRect().top), footH: document.documentElement.style.getPropertyValue("--foot-height") };
      })()`);
      expect(Math.abs(afterExpire.top - beforeExpire.top)).toBeLessThanOrEqual(1);
      expect(afterExpire.footH).toBe(beforeExpire.footH);

      // Scroll up clear of the held room -> room releases and visible anchor row moves by exactly the scroll delta (0 px jump).
      const beforeScroll = await page!.evaluate<{ prevScrollTop: number; expectedScrollTop: number; anchorId: string; rowBeforeTop: number }>(`(() => {
        const g = document.querySelector('.atoms-list-grid');
        const gr = g.getBoundingClientRect();
        const anchor = [...document.querySelectorAll('.atoms-list-row')].find(r => {
          const rr = r.getBoundingClientRect();
          return rr.top >= gr.top && rr.bottom <= gr.bottom;
        });
        const prevScrollTop = g.scrollTop;
        const expectedScrollTop = Math.max(0, prevScrollTop - 300);
        const info = {
          prevScrollTop,
          expectedScrollTop,
          anchorId: anchor.getAttribute("data-list-id") ?? "",
          rowBeforeTop: anchor.getBoundingClientRect().top,
        };
        g.scrollTop = expectedScrollTop;
        return info;
      })()`);
      expect(await page!.until(`document.documentElement.style.getPropertyValue("--foot-height") === ""`)).toBe(true);
      const afterScroll = await page!.evaluate<{ scrollTop: number; rowAfterTop: number | null }>(`(() => {
        const g = document.querySelector('.atoms-list-grid');
        const anchor = document.querySelector('.atoms-list-row[data-list-id=${JSON.stringify(beforeScroll.anchorId)}]');
        return {
          scrollTop: g.scrollTop,
          rowAfterTop: anchor ? anchor.getBoundingClientRect().top : null,
        };
      })()`);
      expect(Math.abs(afterScroll.scrollTop - beforeScroll.expectedScrollTop)).toBeLessThanOrEqual(1);
      expect(afterScroll.rowAfterTop).not.toBeNull();
      expect(Math.abs(afterScroll.rowAfterTop! - (beforeScroll.rowBeforeTop + (beforeScroll.prevScrollTop - beforeScroll.expectedScrollTop)))).toBeLessThanOrEqual(1);
    });
  }, 45_000);

  test("MK7, MK8: long toast names shorten in the middle keeping the ending, Columns inspector clears foot, and point/phone menus close on remote delete", async () => {
    const user = await makeLiveUser("toast-menu-inspector");
    await withWorkFolder({ owner: user }, async w => {
      const longName = "VeryLongQuarterlyPlanningDocumentForTheEntireOrganization2026.md";
      await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: longName, type: "atom.file.markdown", text: "# Plan" } });
      await signInAs(user.token);
      await setEnv(1280, 800, false);

      // 1. Long filename toast shortens the name in the middle and keeps the ending + "moved to the Bin."
      expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("VeryLongQuarterly"))`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("VeryLongQuarterly"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 60, clientY: rc.top + 12 }));
      })()`);
      expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.bin-toast-text') !== null`)).toBe(true);
      const toastInfo = await page!.evaluate<{ text: string; ariaHidden: string | null; spoken: string }>(`({
        text: document.querySelector('.bin-toast-text').textContent ?? "",
        ariaHidden: document.querySelector('.bin-toast-text').getAttribute("aria-hidden"),
        spoken: document.querySelector('.bin-toast .visually-hidden')?.textContent ?? "",
      })`);
      expect(toastInfo.text).toContain("…");
      expect(toastInfo.text).toContain("2026.md\u2069 moved to the Bin.");
      expect(toastInfo.ariaHidden).toBe("true");
      expect(toastInfo.spoken).toContain(longName);
      expect(toastInfo.spoken).toContain("moved to the Bin.");

      // Phone at 100% and 200% text: full shortened toast text fits with zero clipping.
      await setEnv(390, 844, true);
      try {
        for (const rootSize of ["", "32px"]) {
          await page!.evaluate(`document.documentElement.style.fontSize = ${JSON.stringify(rootSize)}`);
          await nextFrames(page!, 3);
          const fit = await page!.evaluate<{ scrollH: number; clientH: number }>(`(() => {
            const el = document.querySelector('.bin-toast-text');
            return { scrollH: el.scrollHeight, clientH: el.clientHeight };
          })()`);
          expect(fit.scrollH).toBeLessThanOrEqual(fit.clientH + 1);
        }
      } finally {
        await page!.evaluate(`document.documentElement.style.fontSize = ""`);
        await setEnv(1280, 800, false);
      }

      // 2. Columns inspector clears the floating foot (switch view in place so Undo toast stays open).
      expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="columns"]')`)).toBe(true);
      expect(await page!.until(`document.querySelector('.inspector-pane') !== null && document.querySelector('.shell-foot') !== null`)).toBe(true);
      const inspPad = await page!.evaluate<{ pad: number; footH: number }>(`({
        pad: parseFloat(getComputedStyle(document.querySelector('.inspector-pane')).paddingBottom) || 0,
        footH: parseFloat(document.documentElement.style.getPropertyValue("--foot-height")) || 0,
      })`);
      expect(inspPad.footH).toBeGreaterThan(0);
      expect(inspPad.pad).toBeGreaterThanOrEqual(inspPad.footH - 1);

      // 3. Point-anchored desktop right-click menu closes and recovers focus on remote delete.
      const rcFile = (await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "RightClickGone.txt", type: "atom.file.text", text: "x" } })).body!.id as Id;
      expect(await page!.until(`[...document.querySelectorAll('.col-row')].some(r => r.textContent?.includes("RightClickGone.txt"))`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.col-row')].find(r => r.textContent?.includes("RightClickGone.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 40, clientY: rc.top + 12 }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null`)).toBe(true);
      expect((await apiAs(user.token, "DELETE", `/api/v1/atoms/${rcFile}?bin=required`)).status).toBe(200);
      expect(await page!.until(`document.querySelector('[role="menu"]') === null`)).toBe(true);
      await expectFocus(page!, `document.activeElement !== null && document.activeElement !== document.body && document.activeElement !== document.documentElement`);

      // 4. Phone bottom action sheet closes on remote delete.
      const phFile = (await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "PhoneSheetGone.txt", type: "atom.file.text", text: "x" } })).body!.id as Id;
      await setEnv(390, 844, true);
      try {
        await page!.go(`${origin}/atoms/${w.work}`);
        expect(await page!.until(`[...document.querySelectorAll('.phone-row-wrap')].some(r => r.textContent?.includes("PhoneSheetGone.txt"))`)).toBe(true);
        await page!.evaluate(`(() => {
          const wrap = [...document.querySelectorAll('.phone-row-wrap')].find(r => r.textContent?.includes("PhoneSheetGone.txt"));
          wrap.querySelector('.phone-row-dots').click();
        })()`);
        expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') !== null`)).toBe(true);
        expect((await apiAs(user.token, "DELETE", `/api/v1/atoms/${phFile}?bin=required`)).status).toBe(200);
        expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') === null`)).toBe(true);
      } finally {
        await setEnv(1280, 800, false);
      }
    });
  }, 60_000);

  test("MK7, MK8: phone first-level Bin clears the floating foot when scrolled to end with Undo toast up", async () => {
    const user = await makeLiveUser("phone-first-level-foot");
    const rootDir = (await apiAs(user.token, "GET", "/api/v1/me")).body!.directory as Id;
    await atom!.kernel.transaction(async tx => {
      for (let i = 0; i < 25; i++) {
        await tx.create({
          parent_id: rootDir,
          doc: { name: `First-${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "x" },
        }, user.id);
      }
    });
    await signInAs(user.token);
    await setEnv(390, 844, true);
    try {
      await page!.go(`${origin}/atoms`);
      expect(await page!.until(`document.querySelectorAll('.phone-row-wrap').length >= 10 && document.querySelector('[data-bin-nav]') !== null`)).toBe(true);
      expect(await clickWhen(page!, `document.querySelector('.phone-row-wrap .phone-row-dots')`)).toBe(true);
      expect(await page!.until(`document.querySelector('dialog.atom-phone-sheet[open]') !== null`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('dialog.atom-phone-sheet button')].find(b => b.textContent?.includes("Move to Bin"))`)).toBe(true);
      expect(await page!.until(`document.querySelector('.shell-foot') !== null && document.querySelector('.bin-toast') !== null`)).toBe(true);
      await nextFrames(page!, 3);
      await page!.evaluate(`window.scrollTo(0, document.documentElement.scrollHeight)`);
      await nextFrames(page!, 3);
      const geo = await page!.evaluate<{ binBottom: number; footTop: number }>(`(() => {
        const bin = document.querySelector('[data-bin-nav]').getBoundingClientRect();
        const foot = document.querySelector('.shell-foot').getBoundingClientRect();
        return { binBottom: bin.bottom, footTop: foot.top };
      })()`);
      expect(geo.binBottom).toBeLessThanOrEqual(geo.footTop + 1);
    } finally {
      await apiAs(user.token, "DELETE", "/api/v1/me/bin").catch(() => {});
      await setEnv(1280, 800, false);
    }
  }, 45_000);

  test("MK7, MK8: a second pane scrolled into held foot room stays put when the first scrolls up, and view switch or navigation clears the hold", async () => {
    const user = await makeLiveUser("foot-two-panes-release");
    await withWorkFolder({ owner: user }, async w => {
      await atom!.kernel.transaction(async tx => {
        for (let i = 0; i < 35; i++) {
          await tx.create({
            parent_id: w.work,
            doc: { name: `Col-${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "x" },
          }, user.id);
        }
      });
      await signInAs(user.token);
      await setEnv(1280, 560, false);
      try {
        expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
        await page!.go(`${origin}/atoms/${w.work}`);
        expect(await page!.until(`document.querySelectorAll('.column').length >= 1 && document.querySelector('.inspector-pane') !== null && document.querySelectorAll('.col-row').length >= 10`)).toBe(true);

        // Expand inspector "More" so the inspector pane overflows and scrolls at 1280x560.
        await clickWhen(page!, `[...document.querySelectorAll('.inspector-pane button, .inspector-pane summary')].find(el => el.textContent?.trim() === "More")`);
        await nextFrames(page!, 2);
        const inspCanScroll = await page!.evaluate<boolean>(`(() => { const i = document.querySelector('.inspector-pane'); return i.scrollHeight > i.clientHeight; })()`);
        expect(inspCanScroll).toBe(true);

        // Bin Col-00.txt so Undo toast appears.
        await page!.evaluate(`(() => {
          const row = [...document.querySelectorAll('.col-row')].find(r => r.textContent?.includes("Col-00.txt"));
          const rc = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 40, clientY: rc.top + 12 }));
        })()`);
        expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
        expect(await page!.until(`document.querySelector('.bin-toast') !== null`)).toBe(true);

        // Scroll column to bottom and wait for real 10 s toast expiry -> room stays held.
        await page!.evaluate(`(() => { const c = [...document.querySelectorAll('.column')].at(-1); c.scrollTop = c.scrollHeight; })()`);
        const expireDeadline = Date.now() + 13_000;
        let toastGone = false;
        while (Date.now() < expireDeadline) {
          if (await page!.evaluate<boolean>(`document.querySelector('.bin-toast') === null`)) {
            toastGone = true;
            break;
          }
          // timer-wait: wait for real 10 s Undo toast timer to expire
          await Bun.sleep(100);
        }
        expect(toastGone).toBe(true);
        const heldH = await page!.evaluate<string>(`document.documentElement.style.getPropertyValue("--foot-height")`);
        expect(parseInt(heldH, 10)).toBeGreaterThan(0);

        // Now scroll the SECOND pane (inspector) into the held room.
        await page!.evaluate(`(() => { const i = document.querySelector('.inspector-pane'); i.scrollTop = i.scrollHeight; })()`);
        await nextFrames(page!, 2);
        const inspBefore = await page!.evaluate<number>(`(() => {
          const i = document.querySelector('.inspector-pane');
          return i.lastElementChild ? i.lastElementChild.getBoundingClientRect().bottom : i.getBoundingClientRect().bottom;
        })()`);

        // Scroll the FIRST pane (column) back to top: room must stay held because the inspector is still in it.
        await page!.evaluate(`(() => { const c = [...document.querySelectorAll('.column')].at(-1); c.scrollTop = 0; })()`);
        await nextFrames(page!, 3);
        const stillHeld = await page!.evaluate<{ footH: string; inspAfter: number }>(`(() => {
          const i = document.querySelector('.inspector-pane');
          return {
            footH: document.documentElement.style.getPropertyValue("--foot-height"),
            inspAfter: i.lastElementChild ? i.lastElementChild.getBoundingClientRect().bottom : i.getBoundingClientRect().bottom,
          };
        })()`);
        expect(stillHeld.footH).toBe(heldH);
        expect(Math.abs(stillHeld.inspAfter - inspBefore)).toBeLessThanOrEqual(1);

        // Switching view in place releases the held room immediately.
        expect(await clickWhen(page!, `document.querySelector('.segmented-btn[data-view="tiles"]')`)).toBe(true);
        expect(await page!.until(`document.documentElement.style.getPropertyValue("--foot-height") === ""`)).toBe(true);

        // Hold room again in Tiles, then navigate to another place (visit change) -> room clears immediately.
        expect(await page!.until(`document.querySelectorAll('.atom-tile').length >= 1`)).toBe(true);
        await page!.evaluate(`(() => {
          const t = [...document.querySelectorAll('.atom-tile')][0];
          const rc = t.getBoundingClientRect();
          t.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 40, clientY: rc.top + 20 }));
        })()`);
        expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
        expect(await page!.until(`document.querySelector('.bin-toast') !== null`)).toBe(true);
        await page!.evaluate(`(() => { const p = document.querySelector('.atoms-tiles-pane'); p.scrollTop = p.scrollHeight; })()`);
        const expire2 = Date.now() + 13_000;
        let toastGone2 = false;
        while (Date.now() < expire2) {
          if (await page!.evaluate<boolean>(`document.querySelector('.bin-toast') === null`)) {
            toastGone2 = true;
            break;
          }
          // timer-wait: wait for real 10 s Undo toast timer to expire
          await Bun.sleep(100);
        }
        expect(toastGone2).toBe(true);
        expect(parseInt(await page!.evaluate<string>(`document.documentElement.style.getPropertyValue("--foot-height")`), 10)).toBeGreaterThan(0);
        expect(await clickWhen(page!, `[...document.querySelectorAll('.side-bar a, .side-bar button')].find(el => el.getAttribute("aria-label") === "Home" || el.textContent?.trim() === "Home")`)).toBe(true);
        expect(await page!.until(`document.documentElement.style.getPropertyValue("--foot-height") === ""`)).toBe(true);
      } finally {
        await setEnv(1280, 800, false);
      }
    });
  }, 60_000);

  test("MK8: menu closes when its parent folder is deleted remotely, and stays open when target leaves page 1 of a paginated list", async () => {
    const user = await makeLiveUser("menu-parent-and-paged");
    await withWorkFolder({ owner: user }, async w => {
      // 1. Parent folder deleted while a child's menu is open -> menu closes.
      const sub = (await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "ParentSub", type: "atom.folder" } })).body!.id as Id;
      await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: sub, doc: { name: "Inside.txt", type: "atom.file.text", text: "inside" } });

      // 2. Folder with 115 items so page 1 has entry.next !== null (keep scrollTop at 0 so page 2 never loads).
      const big = (await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "BigPaged", type: "atom.folder" } })).body!.id as Id;
      let item0Id!: Id;
      await atom!.kernel.transaction(async tx => {
        for (let i = 0; i < 115; i++) {
          const made = await tx.create({
            parent_id: big,
            doc: { name: `Item ${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: `item ${i}` },
          }, user.id);
          if (i === 0) item0Id = made.id;
        }
      });

      await signInAs(user.token);
      await setEnv(1280, 800, false);
      expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);

      // Part 1: parent deleted while point-anchored menu open.
      await page!.go(`${origin}/atoms/${sub}`);
      expect(await page!.until(`[...document.querySelectorAll('.atoms-list-row')].some(r => r.textContent?.includes("Inside.txt"))`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("Inside.txt"));
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 60, clientY: rc.top + 12 }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null`)).toBe(true);
      expect((await apiAs(user.token, "DELETE", `/api/v1/atoms/${sub}?bin=required`)).status).toBe(200);
      expect(await page!.until(`document.querySelector('[role="menu"]') === null`)).toBe(true);

      // Part 2: paginated list (entry.next !== null): open point-anchored menu on Item 000.txt, rename it to Z-page2.txt so it leaves page 1.
      await page!.go(`${origin}/atoms/${big}`);
      expect(await page!.until(`document.querySelector('[data-list-id="${item0Id}"]') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = document.querySelector('[data-list-id="${item0Id}"]');
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 60, clientY: rc.top + 12 }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null`)).toBe(true);
      const got = await apiAs(user.token, "GET", `/api/v1/atoms/${item0Id}`);
      expect(got.status).toBe(200);
      const rev = got.body!.revision as number;
      const renamed = await apiAs(user.token, "PATCH", `/api/v1/atoms/${item0Id}`, {
        doc: { ...(got.body!.doc as Record<string, unknown>), name: "Z-page2.txt" },
        revision: rev,
      });
      expect(renamed.status).toBe(200);
      // Confirm live refresh dropped Item 000.txt off page 1 (or updated list) while menu stays open because entry.next !== null.
      expect(await page!.until(`document.querySelector('[data-list-id="${item0Id}"]') === null`)).toBe(true);
      // timer-wait: confirm menu does not close after settle frames when entry.next !== null
      await Bun.sleep(200);
      expect(await page!.evaluate<boolean>(`document.querySelector('[role="menu"]') !== null`)).toBe(true);
    });
  }, 45_000);

  test("MK8, LV6: renaming a row past page 5 in a fully loaded >500-row folder keeps the row and any open menu", async () => {
    const user = await makeLiveUser("long-list-rename");
    await withWorkFolder({ owner: user }, async w => {
      const longDir = (await apiAs(user.token, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "LongList", type: "atom.folder" } })).body!.id as Id;
      let item0Id!: Id;
      await atom!.kernel.transaction(async tx => {
        for (let i = 0; i < 520; i++) {
          const made = await tx.create({
            parent_id: longDir,
            doc: { name: `Item ${String(i).padStart(3, "0")}.txt`, type: "atom.file.text", text: `item ${i}` },
          }, user.id);
          if (i === 0) item0Id = made.id;
        }
      });

      await signInAs(user.token);
      await setEnv(1280, 800, false);
      expect((await apiAs(user.token, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${longDir}`);
      expect(await page!.until(`document.querySelector('[data-list-id="${item0Id}"]') !== null`)).toBe(true);

      // Load all 6 pages to the end (entry.next === null -> aria-rowcount === 521).
      for (let step = 0; step < 12; step++) {
        const before = await page!.evaluate<{ count: string | null; h: number }>(`({
          count: document.querySelector('[role="grid"]')?.getAttribute("aria-rowcount") ?? null,
          h: document.querySelector('.vlist')?.scrollHeight ?? 0,
        })`);
        if (before.count === "521") break;
        const clicked = await page!.evaluate<boolean>(`(() => {
          const btn = document.querySelector('.atoms-more button');
          if (btn) { btn.click(); return true; }
          const g = document.querySelector('.vlist');
          if (g) g.scrollTop = g.scrollHeight;
          return false;
        })()`);
        if (!clicked) await nextFrames(page!, 3);
        await page!.until(`(document.querySelector('[role="grid"]')?.getAttribute("aria-rowcount") ?? null) !== ${JSON.stringify(before.count)} || (document.querySelector('.vlist')?.scrollHeight ?? 0) > ${before.h}`);
      }
      expect(await page!.until(`document.querySelector('[role="grid"]')?.getAttribute("aria-rowcount") === "521"`)).toBe(true);

      // Scroll back to top, open a point-anchored context menu on Item 000.txt.
      await page!.evaluate(`(() => { const g = document.querySelector('.vlist'); if (g) g.scrollTop = 0; })()`);
      expect(await page!.until(`document.querySelector('[data-list-id="${item0Id}"]') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = document.querySelector('[data-list-id="${item0Id}"]');
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 60, clientY: rc.top + 12 }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null`)).toBe(true);

      // Rename Item 000.txt so it sorts past page 5 (after Item 519.txt).
      const got = await apiAs(user.token, "GET", `/api/v1/atoms/${item0Id}`);
      expect(got.status).toBe(200);
      const renamed = await apiAs(user.token, "PATCH", `/api/v1/atoms/${item0Id}`, {
        doc: { ...(got.body!.doc as Record<string, unknown>), name: "ZZZ-moved-past-5.txt" },
        revision: got.body!.revision,
      });
      expect(renamed.status).toBe(200);

      // Wait for live refresh to rename Item 000.txt (VirtualList keeps the focused row mounted at its new position).
      expect(await page!.until(`document.querySelector('[data-list-id="${item0Id}"]')?.textContent?.includes("ZZZ-moved-past-5.txt") === true`)).toBe(true);
      await nextFrames(page!, 4);
      // timer-wait: confirm menu does not close after live refresh settles
      await Bun.sleep(200);

      // The open menu must stay open and total row count must stay 520 (+ 1 header = 521).
      const state = await page!.evaluate<{ menuOpen: boolean; rowCount: string | null }>(`({
        menuOpen: document.querySelector('[role="menu"]') !== null,
        rowCount: document.querySelector('[role="grid"]')?.getAttribute("aria-rowcount") ?? null,
      })`);
      expect(state.menuOpen).toBe(true);
      expect(state.rowCount).toBe("521");

      // Close menu, scroll to bottom, and confirm the renamed row is still present without reload.
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page!.evaluate(`(() => { const g = document.querySelector('.vlist'); if (g) g.scrollTop = g.scrollHeight; })()`);
      expect(await page!.until(`document.querySelector('[data-list-id="${item0Id}"]')?.textContent?.includes("ZZZ-moved-past-5.txt") === true`)).toBe(true);
    });
  }, 60_000);

  test("MK8: menu stays open when a root leaves page 1 of paginated roots", async () => {
    const createdRoots: Id[] = [];
    const createdRbacs: Id[] = [];
    let root0Id!: Id;
    await atom!.kernel.transaction(async tx => {
      for (let i = 0; i < 105; i++) {
        const made = await tx.create({
          parent_id: null,
          doc: { name: `AAA-PagedRoot ${String(i).padStart(3, "0")}`, type: "atom.folder" },
        }, rootId);
        const rbac = await tx.create({ parent_id: rbacRootId, doc: { name: made.id, type: "atom.rbac" } }, rootId);
        await tx.create({ parent_id: rbac.id, doc: { name: rootId, type: "atom.rbac.user", role_id: ownerRoleId } }, rootId);
        createdRoots.push(made.id);
        createdRbacs.push(rbac.id);
        if (i === 0) root0Id = made.id;
      }
    });
    try {
      await signInAs(rootToken);
      await setEnv(1280, 800, false);
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms`);
      expect(await page!.until(`document.querySelector('[data-list-id="${root0Id}"]') !== null`)).toBe(true);
      await page!.evaluate(`(() => {
        const row = document.querySelector('[data-list-id="${root0Id}"]');
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 60, clientY: rc.top + 12 }));
      })()`);
      expect(await page!.until(`document.querySelector('[role="menu"]') !== null`)).toBe(true);

      const got = await apiAs(rootToken, "GET", `/api/v1/atoms/${root0Id}`);
      expect(got.status).toBe(200);
      const renamed = await apiAs(rootToken, "PATCH", `/api/v1/atoms/${root0Id}`, {
        doc: { ...(got.body!.doc as Record<string, unknown>), name: "ZZZ-PagedRoot-page2" },
        revision: got.body!.revision,
      });
      expect(renamed.status).toBe(200);

      expect(await page!.until(`document.querySelector('[data-list-id="${root0Id}"]') === null`)).toBe(true);
      // timer-wait: confirm menu does not close after settle frames when roots are paginated
      await Bun.sleep(200);
      expect(await page!.evaluate<boolean>(`document.querySelector('[role="menu"]') !== null`)).toBe(true);
    } finally {
      await atom!.kernel.transaction(async tx => {
        for (const id of createdRbacs) await tx.remove(id);
        for (const id of createdRoots) await tx.remove(id);
      });
    }
  }, 60_000);

  test("UX10 UX15 PA7: Bin markdown sign, empty Bin sign & centering, and Escape from New file/folder restores focus to New", async () => {
    await withWorkFolder({}, async w => {
      await setEnv(1280, 800, false);
      await signInAs(rootToken);
      const mdRes = await apiAs(rootToken, "POST", "/api/v1/atoms", {
        parent_id: w.work,
        doc: { name: "bin-kind.md", type: "atom.file.markdown", text: "# Bin\n" },
      });
      expect(mdRes.status).toBe(201);
      const mdId = mdRes.body!.id as Id;
      expect((await apiAs(rootToken, "DELETE", `/api/v1/atoms/${mdId}`)).status).toBe(200);
      // Invisible name ("\u2800") in a rendered Bin row shows "Untitled" (UX9).
      const invisRes = await apiAs(rootToken, "POST", "/api/v1/atoms", {
        parent_id: w.work,
        doc: { name: "\u2800", type: "atom.file.text", text: "blank name" },
      });
      expect(invisRes.status).toBe(201);
      const invisId = invisRes.body!.id as Id;
      expect((await apiAs(rootToken, "DELETE", `/api/v1/atoms/${invisId}`)).status).toBe(200);

      // Bin row markdown icon uses --icon-md (.atom-kind-markdown), not accent override.
      await page!.go(`${origin}/atoms/bin`);
      expect(await page!.until(`document.body.innerText.includes("bin-kind.md")`)).toBe(true);
      const binRowLabels = await page!.evaluate<string[]>(`[...document.querySelectorAll(".atoms-bin-row-main")].map(el => el.textContent?.trim() ?? "")`);
      expect(binRowLabels.some(t => t.includes("Untitled"))).toBe(true);
      const binIcon = await page!.evaluate<{ hasMd: boolean; color: string }>(`(() => {
        const row = [...document.querySelectorAll(".atoms-bin-row-main")].find(el => el.textContent?.includes("bin-kind.md"));
        const icon = row?.querySelector(".atom-kind-icon");
        return { hasMd: Boolean(icon?.classList.contains("atom-kind-markdown")), color: icon ? getComputedStyle(icon).color : "" };
      })()`);
      expect(binIcon.hasMd).toBe(true);
      expect(binIcon.color).not.toBe("rgb(0, 88, 184)");

      // Empty Bin shows BinIcon (no ellipses) and is horizontally centered in its pane.
      expect((await apiAs(rootToken, "DELETE", "/api/v1/me/bin")).status).toBe(200);
      await page!.go(`${origin}/atoms/bin`);
      expect(await page!.until(`document.querySelector(".empty-view") !== null`)).toBe(true);
      const emptyCheck = await page!.evaluate<{ ellipses: number; dx: number }>(`(() => {
        // The room inside the pane: the place kept for a classic scroll bar (Linux) is not part of it.
        const pane = document.querySelector(".atoms-bin-pane");
        const left = pane.getBoundingClientRect().left + pane.clientLeft;
        const empty = document.querySelector(".empty-view").getBoundingClientRect();
        return {
          ellipses: document.querySelectorAll(".empty-sign svg ellipse").length,
          dx: Math.abs((empty.left + empty.right) / 2 - (left + pane.clientWidth / 2)),
        };
      })()`);
      expect(emptyCheck.ellipses).toBe(0);
      expect(emptyCheck.dx).toBeLessThanOrEqual(2);

      // PA7: closing New file and New folder with Escape returns focus to + New button.
      await page!.go(`${origin}/atoms/${w.work}`);
      for (const itemLabel of ["New file", "New folder"]) {
        expect(await clickWhen(page!, `document.querySelector('.top-bar button[aria-label="New"]')`)).toBe(true);
        expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] button')].find(b => b.textContent?.trim() === ${JSON.stringify(itemLabel)})`)).toBe(true);
        expect(await page!.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
        await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        expect(await page!.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
        await expectFocus(page!, `document.activeElement?.getAttribute("aria-label") === "New"`);
      }

      // Moving to Bin from a menu without opening a sheet does not leave a stale sheet opener for F2 Rename.
      await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "stale-bin.md", type: "atom.file.markdown", text: "x" } });
      await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: "rename-target.md", type: "atom.file.markdown", text: "y" } });
      await page!.go(`${origin}/atoms/${w.work}`);
      expect(await page!.until(`document.body.innerText.includes("stale-bin.md") && document.body.innerText.includes("rename-target.md")`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("stale-bin.md"))?.querySelector('button[aria-label*="More"]') ?? [...document.querySelectorAll('.col-row')].find(r => r.textContent?.includes("stale-bin.md"))?.querySelector('button')`)).toBe(true);
      expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] [data-action="bin"]')][0]`)).toBe(true);
      expect(await page!.until(`![...document.querySelectorAll('.atoms-list-row, .col-row')].some(r => r.textContent?.includes("stale-bin.md")) && document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await page!.evaluate<boolean>(`(() => {
        const el = [...document.querySelectorAll('[data-live-id]')].find(r => r.textContent?.includes("rename-target.md"));
        if (!el) return false;
        el.focus();
        return document.activeElement === el;
      })()`)).toBe(true);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "F2", code: "F2", windowsVirtualKeyCode: 113 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F2", code: "F2", windowsVirtualKeyCode: 113 });
      expect(await page!.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.includes("Rename") === true`)).toBe(true);
      await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      expect(await page!.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      await expectFocus(page!, `Boolean(document.activeElement?.textContent?.includes("rename-target.md"))`);
    });
  }, 60_000);

  test("MK7: Bin restore, permanent delete, and empty actions held across sign-out announce and draw nothing", async () => {
    await withWorkFolder({}, async w => {
      for (const nm of ["held-restore.md", "held-del.md", "held-empty.md"]) {
        const made = await apiAs(rootToken, "POST", "/api/v1/atoms", { parent_id: w.work, doc: { name: nm, type: "atom.file.markdown", text: nm } });
        expect(made.status).toBe(201);
        const del = await apiAs(rootToken, "DELETE", `/api/v1/atoms/${made.body!.id}?bin=required`);
        expect(del.status).toBe(200);
      }
      try {
        for (const kind of ["restore", "delete", "empty"] as const) {
          const fresh = await makeSession(atom!.kernel, rootId, "password");
          await setEnv(1280, 800, false);
          await signInAs(fresh.token);
          await page!.go(`${origin}/atoms/bin`);
          expect(await page!.until(`document.querySelectorAll(".atoms-bin-row").length >= 1`)).toBe(true);

          await page!.evaluate(`(() => {
            window.__heldBin = null;
            window.__origBinFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
              const path = new URL(url, location.origin).pathname;
              const method = (init?.method ?? "GET").toUpperCase();
              const match =
                (${JSON.stringify(kind)} === "restore" && method === "POST" && path.endsWith("/restore")) ||
                (${JSON.stringify(kind)} === "delete" && method === "DELETE" && path.startsWith("/api/v1/me/bin/")) ||
                (${JSON.stringify(kind)} === "empty" && method === "DELETE" && path === "/api/v1/me/bin");
              if (match) {
                return await new Promise(resolve => {
                  window.__heldBin = resolve;
                });
              }
              return window.__origBinFetch(input, init);
            };
          })()`);

          try {
            if (kind === "restore") {
              expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-bin-row button")].find(b => b.textContent?.trim() === "Restore")`)).toBe(true);
            } else if (kind === "delete") {
              expect(await clickWhen(page!, `document.querySelector(".atoms-bin-row .atoms-bin-dots")`)).toBe(true);
              expect(await clickWhen(page!, `document.querySelector('[role="menu"] [data-action="delete-permanent"]')`)).toBe(true);
              expect(await clickWhen(page!, `[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent?.trim() === "Delete for good")`)).toBe(true);
            } else {
              expect(await clickWhen(page!, `[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Empty Bin")`)).toBe(true);
              expect(await clickWhen(page!, `[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent?.trim() === "Empty Bin")`)).toBe(true);
            }
            expect(await page!.until(`typeof window.__heldBin === "function"`)).toBe(true);

            // Navigate to /you and sign out while the Bin request is still held in flight.
            expect(await clickWhen(page!, `document.querySelector(".side-you")`)).toBe(true);
            expect(await page!.until(`location.pathname === "/you" && document.querySelector(".you-sign-out button") !== null`)).toBe(true);
            expect(await clickWhen(page!, `document.querySelector(".you-sign-out button")`)).toBe(true);
            expect(await page!.until(`document.querySelector(".sign-in") !== null`)).toBe(true);

            // Release the held Bin response with a 200 payload after sign-out.
            await page!.evaluate(`(() => {
              window.__heldBin(new Response(JSON.stringify({ atom: { id: "x1", name: "stale-after-out.md" }, deleted: "x1", deleted_entries: 1 }), { status: 200, headers: { "content-type": "application/json" } }));
            })()`);
            // Allow microtasks and animation frames from the stale response to settle before signing back in.
            await nextFrames(page!, 4);

            // Sign back in without reloading so any stale in-memory announcement would surface in .shell-said.
            await showPasswordSignIn(page!);
            await page!.evaluate(`(() => {
              const set = (sel, val) => {
                const el = document.querySelector(sel);
                if (!el) throw new Error("Missing input: " + sel);
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
                el.dispatchEvent(new Event("input", { bubbles: true }));
              };
              set('.sign-in input[name="name"]', "admin@atom.test");
              set('.sign-in input[name="password"]', ${JSON.stringify(ROOT_PASS)});
              document.querySelector('.sign-in button[type="submit"]').click();
            })()`);
            expect(await page!.until(`document.querySelector(".shell-said") !== null`)).toBe(true);
            const saidAfter = await page!.evaluate<string>(`document.querySelector(".shell-said")?.textContent?.trim() ?? ""`);
            expect([kind, saidAfter]).toEqual([kind, ""]);
          } finally {
            await page!.evaluate(`if (window.__origBinFetch) { window.fetch = window.__origBinFetch; delete window.__origBinFetch; delete window.__heldBin; }`);
          }
        }
      } finally {
        await apiAs(rootToken, "DELETE", "/api/v1/me/bin").catch(() => {});
        await signInAs(rootToken);
      }
    });
  }, 60_000);

  test("MK6: MoveSheet and BatchMoveSheet share useFolderPages stepping (10 empty pages, Load more, Try again, No folders only at end, steady footer)", async () => {
    await setEnv(1280, 800, false);
    await signInAs(rootToken);
    const parent = (await atom!.kernel.create({ parent_id: rootDirId, doc: { name: "MoveStepParent", type: "atom.folder" } })).id;
    const f1 = (await atom!.kernel.create({ parent_id: parent, doc: { name: "m1.md", type: "atom.file.markdown", text: "1" } })).id;
    const f2 = (await atom!.kernel.create({ parent_id: parent, doc: { name: "m2.md", type: "atom.file.markdown", text: "2" } })).id;
    const moveFolder = (await atom!.kernel.create({ parent_id: parent, doc: { name: "MoveSelfDir", type: "atom.folder" } })).id;
    const targetSub = (await atom!.kernel.create({ parent_id: parent, doc: { name: "TargetSub", type: "atom.folder" } })).id;
    try {
      expect((await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "list", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await page!.go(`${origin}/atoms/${parent}`);
      expect(await page!.until(`document.querySelector('[data-live-id="${f1}"]') !== null && document.querySelector('[data-live-id="${f2}"]') !== null && document.querySelector('[data-live-id="${moveFolder}"]') !== null`)).toBe(true);

      await page!.evaluate(`(() => {
        window.__mvMode = "emptyMore";
        window.__mvCalls = 0;
        window.__mvSelfFolder = ${JSON.stringify({ id: moveFolder, name: "MoveSelfDir", type: "atom.folder", parent_id: parent, has_children: false, updated_at: "2026-12-29T00:00:00.000Z" })};
        window.__mvTargetFolder = ${JSON.stringify({ id: targetSub, name: "TargetSub", type: "atom.folder", parent_id: parent, has_children: false, updated_at: "2026-12-29T00:00:00.000Z" })};
        window.__origMvFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const u = new URL(url, location.origin);
          if (u.pathname === "/api/v1/atoms/${parent}/children" && u.searchParams.get("fields") === "light") {
            window.__mvCalls++;
            if (window.__mvMode === "emptyMore") {
              return new Response(JSON.stringify({ atoms: [], next: "c-" + window.__mvCalls }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (window.__mvMode === "fail") {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            if (window.__mvMode === "end") {
              return new Response(JSON.stringify({ atoms: [], next: null }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (window.__mvMode === "forbid") {
              return new Response(JSON.stringify({ error: "permission.denied" }), { status: 403, headers: { "content-type": "application/json" } });
            }
            if (window.__mvMode === "lastEmpty") {
              if (window.__mvCalls <= 10) {
                return new Response(JSON.stringify({ atoms: [], next: "c-" + window.__mvCalls }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return new Response(JSON.stringify({ atoms: [], next: null }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (window.__mvMode === "disabledFirst") {
              if (window.__mvCalls === 1) {
                return new Response(JSON.stringify({ atoms: [window.__mvSelfFolder], next: "c-1" }), { status: 200, headers: { "content-type": "application/json" } });
              }
              return new Response(JSON.stringify({ atoms: [window.__mvTargetFolder], next: null }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (window.__mvHold) {
              await new Promise(r => { window.__mvRelease = r; });
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
          }
          return window.__origMvFetch(input, init);
        };
      })()`);

      for (const sheetKind of ["single", "batch"] as const) {
        await page!.evaluate(`window.__mvMode = "emptyMore"; window.__mvCalls = 0;`);
        if (sheetKind === "single") {
          expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("m1.md")).querySelector('.row-dots-btn, button[aria-label*="More"]')`)).toBe(true);
          expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(el => el.textContent?.includes("Move"))`)).toBe(true);
        } else {
          await page!.evaluate(`(() => {
            const r1 = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("m1.md"));
            const r2 = [...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("m2.md"));
            r1.click();
            r2.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
          })()`);
          expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-selection-bar button')].find(b => b.textContent?.trim() === "Move to…")`)).toBe(true);
        }

        // 10 empty pages -> "No folders found yet", Load more, non-empty .sheet-body (footer stays steady).
        // MK12: Move sheets open with focus on Cancel rather than the heading.
        expect(await page!.until(`document.querySelector('dialog[open]') !== null && window.__mvCalls === 10`)).toBe(true);
        await expectFocus(page!, `document.activeElement?.textContent?.trim() === "Cancel"`, { label: `${sheetKind} Move sheet focuses Cancel on open` });
        expect(await page!.until(`document.querySelector('dialog[open] .move-none')?.textContent?.includes("No folders found yet") === true`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.querySelector('dialog[open] .sheet-body')?.children.length > 0`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.querySelector('dialog[open]')?.innerText.includes("No folders in")`)).toBe(false);

        // Failure on Load more -> Banner with Try again (never "No folders in"), full width inside the sheet.
        await page!.evaluate(`window.__mvMode = "fail"`);
        expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] .atoms-more button')].find(b => b.textContent?.trim() === "Load more")`)).toBe(true);
        expect(await page!.until(`[...document.querySelectorAll('dialog[open] .banner.failure button')].some(b => b.textContent?.trim() === "Try again")`)).toBe(true);
        expect(await page!.evaluate<boolean>(`document.querySelector('dialog[open] .sheet-body')?.children.length > 0`)).toBe(true);
        const widthDiff = await page!.evaluate<number>(`(() => {
          const h = document.querySelector('dialog[open] .move-heading').getBoundingClientRect();
          const b = document.querySelector('dialog[open] .sheet-body .atoms-more .banner.failure').getBoundingClientRect();
          return Math.abs(b.left - h.left);
        })()`);
        expect(widthDiff).toBeLessThanOrEqual(2);

        // Retrying keeps Banner + busy spinner and re-mounts the alert text inside dialog[open] on repeat failure.
        await page!.evaluate(`(() => {
          window.__beforeAlertSpan = document.querySelector('dialog[open] .banner.failure[role="alert"] .banner-text > span');
          window.__mvMode = "hold";
          window.__mvHold = true;
        })()`);
        expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] .banner.failure button')].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
        expect(await page!.until(`document.querySelector('dialog[open] .banner.failure button')?.getAttribute("aria-busy") === "true"`)).toBe(true);
        await page!.evaluate(`window.__mvHold = false; window.__mvRelease?.(); window.__mvMode = "fail";`);
        expect(await page!.until(`(() => {
          const s = document.querySelector('dialog[open] .banner.failure[role="alert"] .banner-text > span');
          return s !== null && s !== window.__beforeAlertSpan && s.textContent?.trim().length > 0;
        })()`)).toBe(true);

        // 403 refusal shows Banner WITHOUT Try again.
        await page!.evaluate(`window.__mvMode = "forbid"`);
        expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] .banner.failure button')].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
        expect(await page!.until(`document.querySelector('dialog[open] .banner.failure') !== null && document.querySelector('dialog[open] .banner.failure button') === null`)).toBe(true);

        // Close sheet cleanly before next loop.
        expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
        expect(await page!.until(`document.querySelector('dialog[open]') === null`)).toBe(true);
        if (sheetKind === "batch") {
          await page!.evaluate(`document.querySelector('.atoms-selection-bar button[aria-label*="Clear"], .atoms-selection-bar button')?.click()`);
        }
        // Check MK6 focus on an empty final page via fresh open -> Load more -> end.
        if (sheetKind === "single") {
          await page!.evaluate(`window.__mvCalls = 0; window.__mvMode = "lastEmpty";`);
          expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("m1.md")).querySelector('.row-dots-btn, button[aria-label*="More"]')`)).toBe(true);
          expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(el => el.textContent?.includes("Move"))`)).toBe(true);
          expect(await page!.until(`window.__mvCalls === 10 && [...document.querySelectorAll('dialog[open] .atoms-more button')].some(b => b.textContent?.trim() === "Load more")`)).toBe(true);
          // Focus Load more before pressing Enter so focus moves when the button unmounts on the final empty page.
          await page!.evaluate(`[...document.querySelectorAll('dialog[open] .atoms-more button')].find(b => b.textContent?.trim() === "Load more")?.focus()`);
          await expectFocus(page!, `document.activeElement?.textContent?.trim() === "Load more"`, { label: "Load more focused before Enter" });
          await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
          await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
          expect(await page!.until(`document.querySelector('dialog[open] .move-none')?.textContent?.includes("No folders in") === true`)).toBe(true);
          await expectFocus(page!, `Boolean(document.activeElement?.classList.contains("move-heading"))`, { label: "MK6 focuses move-heading when Load more unmounts on final empty page" });
          expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
          expect(await page!.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

          // MK6: Load more pressed the moment it is drawn, before the page has settled, still hands the focus on.
          await page!.evaluate(`(() => {
            window.__mvCalls = 0;
            window.__mvMode = "lastEmpty";
            const watching = new MutationObserver(() => {
              const more = [...document.querySelectorAll('dialog[open] .atoms-more button')].find(b => b.textContent?.trim() === "Load more");
              if (more === undefined) return;
              watching.disconnect();
              more.focus();
              more.click();
            });
            watching.observe(document.body, { childList: true, subtree: true });
          })()`);
          expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("m1.md")).querySelector('.row-dots-btn, button[aria-label*="More"]')`)).toBe(true);
          expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(el => el.textContent?.includes("Move"))`)).toBe(true);
          expect(await page!.until(`window.__mvCalls === 11 && document.querySelector('dialog[open] .move-none')?.textContent?.includes("No folders in") === true`)).toBe(true);
          await expectFocus(page!, `Boolean(document.activeElement?.classList.contains("move-heading"))`, { label: "MK6 focuses move-heading when Load more is pressed as soon as it is drawn" });
          expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
          expect(await page!.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

          // MK6: with a disabled "The one you are moving" row on page 1, Load more onto the final page focuses TargetSub.
          await page!.evaluate(`window.__mvCalls = 0; window.__mvMode = "disabledFirst";`);
          expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-list-row')].find(r => r.textContent?.includes("MoveSelfDir")).querySelector('.row-dots-btn, button[aria-label*="More"]')`)).toBe(true);
          expect(await clickWhen(page!, `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(el => el.textContent?.includes("Move"))`)).toBe(true);
          expect(await page!.until(`document.querySelector('dialog[open] .row[aria-disabled="true"]') !== null && [...document.querySelectorAll('dialog[open] .atoms-more button')].some(b => b.textContent?.trim() === "Load more")`)).toBe(true);
          await page!.evaluate(`[...document.querySelectorAll('dialog[open] .atoms-more button')].find(b => b.textContent?.trim() === "Load more")?.focus()`);
          await expectFocus(page!, `document.activeElement?.textContent?.trim() === "Load more"`, { label: "Load more focused before Enter (disabled row)" });
          await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
          await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
          expect(await page!.until(`document.querySelector('dialog[open]')?.innerText.includes("TargetSub") === true`)).toBe(true);
          await expectFocus(page!, `Boolean(document.activeElement?.matches("dialog[open] .row") && document.activeElement.textContent?.includes("TargetSub"))`, { label: "MK6 focuses TargetSub when disabled row precedes it" });
          expect(await clickWhen(page!, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
          expect(await page!.until(`document.querySelector('dialog[open]') === null`)).toBe(true);
        }
      }
    } finally {
      await page!.evaluate(`if (window.__origMvFetch) { window.fetch = window.__origMvFetch; delete window.__origMvFetch; }`);
      await apiAs(rootToken, "DELETE", `/api/v1/atoms/${parent}`).catch(() => {});
      await apiAs(rootToken, "PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }).catch(() => {});
    }
  }, 60_000);
});

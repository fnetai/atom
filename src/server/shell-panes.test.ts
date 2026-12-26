// UX1, UX4, UX20: end-to-end Chrome tests for resizable Atoms panes (Explorer tree and About),
// covering persistence with zero first-paint jump, CSS clamp bounds on resize, iframe-safe drag
// end / Escape / focus restore / pointercancel, zero-movement clicks leaving stored widths
// untouched, remount-free About/tree/overlay transitions, print layout, waiting pill centering over
// resized content, delayed lazy chunk press-before-arrival, keyboard & ARIA semantics, corrupt
// localStorage, zero network writes, over-drag clamping, and hidden dividers on touch pointers.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  shellReady,
  showPasswordSignIn,
  typeInFrame,
  type Page,
} from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX20: CI has no Chrome to check resizable panes with");

const lines: string[] = [];
const log = { info: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's panes test password" };

let atom: Started | undefined;
let page: Page | undefined;
let origin = "";
let adminCookie = "";
let adminGuard = "";
let rootDir!: Id;
let noteId!: Id;
let listFolderId!: Id;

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

/** Resizes the fine-pointer browser without ever enabling touch emulation (Linux keeps fine pointer). */
async function setDesktop(p: Page, width: number, height: number): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  });
  await resize(p, { width, height, mobile: false }, shellReady(height));
}

async function dispatchKey(p: Page, key: string, code: string, keyCode: number): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
}

async function dispatchChar(p: Page, text: string): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", text, unmodifiedText: text });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", text });
}

async function evalInAppFrame<T = unknown>(p: Page, expression: string): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
  if (!shownSrc) throw new Error("No shown iframe.app-frame");
  const { targetInfos } = (await p.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  };
  const info = targetInfos.find(t => t.url === shownSrc) ?? targetInfos.find(t => t.type === "iframe" && t.url.includes("/frame"));
  if (info === undefined) throw new Error(`No frame target matching ${shownSrc}`);
  const { sessionId } = (await p.send("Target.attachToTarget", { targetId: info.targetId, flatten: true })) as { sessionId: string };
  try {
    const res = await p.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value as T;
  } finally {
    await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

async function dragHandle(p: Page, selector: string, deltaX: number, mode: "up" | "cancel" | "escape" = "up"): Promise<void> {
  await p.evaluate(`(() => {
    const h = document.querySelector(${JSON.stringify(selector)});
    const r = h.getBoundingClientRect();
    const startX = r.left + r.width / 2;
    const y = r.top + Math.min(80, Math.max(20, r.height / 2));
    h.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: startX, clientY: y }));
  })()`);
  expect(await p.until(`document.querySelector(${JSON.stringify(selector)})?.classList.contains("dragging") === true`)).toBe(true);
  await p.evaluate(`(() => {
    const h = document.querySelector(${JSON.stringify(selector)});
    const r = h.getBoundingClientRect();
    const startX = r.left + r.width / 2;
    const y = r.top + Math.min(80, Math.max(20, r.height / 2));
    h.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: startX + (${deltaX}), clientY: y }));
  })()`);
  await nextFrames(p, 3);
  if (mode === "up") {
    await p.evaluate(`(() => {
      const h = document.querySelector(${JSON.stringify(selector)});
      const r = h.getBoundingClientRect();
      const startX = r.left + r.width / 2;
      const y = r.top + Math.min(80, Math.max(20, r.height / 2));
      h.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: startX + (${deltaX}), clientY: y }));
    })()`);
  } else if (mode === "cancel") {
    await p.evaluate(`(() => {
      const h = document.querySelector(${JSON.stringify(selector)});
      h.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse" }));
    })()`);
  } else {
    await dispatchKey(p, "Escape", "Escape", 27);
  }
  await nextFrames(p, 2);
}

async function openExplorerOnNote(p: Page, targetOrigin: string): Promise<void> {
  await p.go(`${targetOrigin}/atoms/${noteId}`);
  expect(await p.until(`document.querySelector('.view-switch-btn[data-view="explorer"]') !== null`)).toBe(true);
  expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
  expect(await p.until(`document.querySelector('.explorer-tree-pane') !== null && document.querySelector('.split-handle[data-split-name="tree"]') !== null`)).toBe(true);
}

async function signInPage(p: Page, targetOrigin: string): Promise<void> {
  await p.go(`${targetOrigin}/`);
  expect(await p.until(`document.querySelector(".sign-in") || document.querySelector(".home-title")`)).toBe(true);
  if (!(await p.evaluate<boolean>(`!!document.querySelector(".home-title")`))) {
    await showPasswordSignIn(p);
    await p.evaluate(`(() => {
      const inputs = [...document.querySelectorAll(".sign-in input")];
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(inputs[0], ${JSON.stringify(ADMIN.name)});
      set(inputs[1], ${JSON.stringify(ADMIN.password)});
      document.querySelector(".sign-in form").requestSubmit();
    })()`);
    expect(await p.until(`document.querySelector(".home-title")`)).toBe(true);
  }
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  origin = `http://localhost:${atom.port}`;
  const code = lines.findLast(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
  const setup = await fetch(`http://127.0.0.1:${atom.port}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code, ...ADMIN }),
  });
  expect(setup.status).toBe(201);
  adminCookie = setup.headers.getSetCookie().map(l => l.split(";")[0]!).join("; ");
  adminGuard = ((await setup.json()) as { guard: string }).guard;
  const me = await adminAsk("GET", "/api/v1/me");
  rootDir = me.body.directory;

  const k = atom.kernel;
  noteId = (
    await k.create({
      parent_id: rootDir,
      doc: { name: "Very Long Quarterly Planning Note.md", type: "atom.file.markdown", text: "# Quarterly Plan\n\nBody text for pane testing." },
    })
  ).id;

  listFolderId = (await k.create({ parent_id: rootDir, doc: { name: "ScrollList", type: "atom.folder" } })).id;
  await k.transaction(async tx => {
    for (let i = 1; i <= 45; i++) {
      await tx.create({ parent_id: listFolderId, doc: { name: `Item-${String(i).padStart(2, "0")}.txt`, type: "atom.file.text", text: "item" } });
    }
  });

  // Dedicated fine-pointer browser that never enables touch emulation.
  page = await openChrome(chrome, { finePointer: true });
  await signInPage(page, origin);
  await setDesktop(page, 1280, 800);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe("resizable Atoms panes (UX1, UX4, UX20)", () => {
  if (chrome === null) return;

  test("UX20: drag persists tree width across reload with zero first-paint jump, sends zero network requests, and stores numbers only", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await page!.go(`${origin}/atoms/${rootDir}`);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="tree"]') !== null`)).toBe(true);

    await page!.evaluate(`(() => {
      window.__paneFetches = [];
      const orig = window.fetch.bind(window);
      window.fetch = (...args) => { window.__paneFetches.push(String(args[0])); return orig(...args); };
    })()`);
    const beforeW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 100, "up");
    const afterW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(afterW).toBeGreaterThan(beforeW + 60);
    expect(await page!.evaluate<boolean>(`document.body.classList.contains("split-dragging")`)).toBe(false);
    expect(await page!.evaluate<string[]>(`window.__paneFetches`)).toEqual([]);

    const stored = await page!.evaluate<Record<string, unknown>>(`JSON.parse(localStorage.getItem("atom.panes") || "{}")`);
    expect(Object.keys(stored)).toEqual(["tree"]);
    expect(typeof stored.tree).toBe("number");
    expect(Number.isFinite(stored.tree as number)).toBe(true);

    const probe = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__firstTreeWidths = [];
        const obs = new MutationObserver(() => {
          const el = document.querySelector('.explorer-tree-pane');
          if (el) {
            const w = Math.round(el.getBoundingClientRect().width);
            if (w > 0) window.__firstTreeWidths.push(w);
          }
        });
        obs.observe(document, { childList: true, subtree: true });`,
    });
    try {
      await page!.reload();
      expect(await page!.until(`document.querySelector('.explorer-tree-pane') !== null`)).toBe(true);
      await nextFrames(page!, 3);
      const reloadInfo = await page!.evaluate<{ widths: number[]; finalW: number }>(`({
        widths: window.__firstTreeWidths.slice(0, 5),
        finalW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
      })`);
      expect(Math.abs(reloadInfo.finalW - afterW)).toBeLessThanOrEqual(2);
      if (reloadInfo.widths.length > 0) {
        expect(Math.abs(reloadInfo.widths[0]! - reloadInfo.finalW)).toBeLessThanOrEqual(2);
      }
    } finally {
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: probe.identifier }).catch(() => {});
    }
  }, 45_000);

  test("UX20: narrowing clamps panes without losing stored width, zero-movement click writes nothing, and tree + About keeps content >= 420 px", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);

    // Zero-movement click with no stored width keeps localStorage["atom.panes"] absent and --split-w empty.
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 0, "up");
    expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`)).toBeNull();
    expect(await page!.evaluate<string>(`document.querySelector('.explorer-tree-pane').parentElement.style.getPropertyValue("--split-w")`)).toBe("");

    // Open About panel so all 3 panes sit side by side.
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);

    // Drag tree 2000 px right: content must still hold >= 420 px (26.25 rem) and tree must never close.
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 2000, "up");
    const widest = await page!.evaluate<{ treeW: number; contentW: number; infoW: number }>(`({
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
      contentW: Math.round(document.querySelector('.explorer-content').getBoundingClientRect().width),
      infoW: Math.round(document.querySelector('.atoms-info-pane').getBoundingClientRect().width),
    })`);
    expect(widest.treeW).toBeGreaterThanOrEqual(175);
    expect(widest.contentW).toBeGreaterThanOrEqual(419);
    expect(widest.infoW).toBeGreaterThanOrEqual(239);

    // Drag tree 2000 px left: stays >= --pane-min (176 px), never closes.
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', -2000, "up");
    const least = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(least).toBeGreaterThanOrEqual(175);

    // Narrow with stored width 26 rem, click with zero movement, widen again -> original 26 rem returns intact.
    await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ tree: 26 }))`);
    await openExplorerOnNote(page!, origin);
    await setDesktop(page!, 1000, 800);
    const narrowed = await page!.evaluate<{ contentW: number }>(`({
      contentW: Math.round(document.querySelector('.explorer-content').getBoundingClientRect().width),
    })`);
    expect(narrowed.contentW).toBeGreaterThanOrEqual(419);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 0, "up");
    expect(await page!.evaluate<number>(`JSON.parse(localStorage.getItem("atom.panes")).tree`)).toBe(26);
    await setDesktop(page!, 1440, 900);
    const restored = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(Math.abs(restored - 416)).toBeLessThanOrEqual(2);
    await setDesktop(page!, 1280, 800);
  }, 45_000);

  test("UX20: About, tree hide/show, and narrow/wide transitions never remount open editor or List/Tiles scroll", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll('.explorer-bar .explorer-action-btn')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
    expect(await page!.until(`document.querySelector('.explorer-bar .explorer-action-btn')?.textContent?.trim() === "Done"`)).toBe(true);
    let cmReady = false;
    for (let i = 0; i < 40 && !cmReady; i++) {
      cmReady = await evalInAppFrame<boolean>(page!, `Boolean(document.querySelector(".cm-content"))`).catch(() => false);
      // timer-wait: wait for CodeMirror to mount inside sandboxed editor iframe
      if (!cmReady) await Bun.sleep(100);
    }
    expect(cmReady).toBe(true);
    await page!.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    await evalInAppFrame(page!, `window.__sameEditor = 1; document.querySelector(".cm-content").focus();`);
    expect(await page!.until(`document.activeElement?.tagName === "IFRAME"`)).toBe(true);
    await typeInFrame(page!, expr => evalInAppFrame(page!, expr), "UNSAVED_KEEP", { expected: "UNSAVED_KEEP" });
    await page!.evaluate(`(() => {
      window.__origContent = document.querySelector('.explorer-content');
      window.__origBox = document.querySelector('.app-frame-box');
      window.__origFrame = document.querySelector('iframe.app-frame');
      window.__origTree = document.querySelector('.explorer-tree-pane');
    })()`);

    const checkSame = async (label: string) => {
      await nextFrames(page!, 2);
      const res = await page!.evaluate<{ sameContent: boolean; sameBox: boolean; sameFrame: boolean; sameTree: boolean | null }>(`({
        sameContent: document.querySelector('.explorer-content') === window.__origContent,
        sameBox: document.querySelector('.app-frame-box') === window.__origBox,
        sameFrame: document.querySelector('iframe.app-frame') === window.__origFrame,
        sameTree: document.querySelector('.explorer-tree-pane') ? document.querySelector('.explorer-tree-pane') === window.__origTree : null,
      })`);
      expect([label, res.sameContent, res.sameBox, res.sameFrame]).toEqual([label, true, true, true]);
      if (label !== "tree-shown" && res.sameTree !== null) expect([label, res.sameTree]).toEqual([label, true]);
      const inner = await evalInAppFrame<{ mark: number; text: string }>(page!, `({ mark: window.__sameEditor, text: document.querySelector(".cm-content")?.textContent ?? "" })`);
      expect([label, inner.mark]).toEqual([label, 1]);
      expect(inner.text, label).toContain("UNSAVED_KEEP");
    };

    expect(await clickWhen(page!, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await checkSame("about-open");
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    await checkSame("about-closed");

    expect(await clickWhen(page!, `document.querySelector('[data-tree-toggle]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.explorer-tree-pane') === null`)).toBe(true);
    await checkSame("tree-hidden");
    expect(await clickWhen(page!, `document.querySelector('[data-tree-toggle]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.explorer-tree-pane') !== null`)).toBe(true);
    await checkSame("tree-shown");

    // Crossing 1280 -> 720 closes narrow overlay unless opened; editor stays intact either way.
    // Open the overlay tree at 720 px, capture <aside>, then widen to 1280 px to prove overlay -> split keeps the same <aside>.
    await setDesktop(page!, 720, 800);
    expect(await page!.until(`document.querySelector('.atoms-explorer.narrow-split') !== null`)).toBe(true);
    await checkSame("narrow-closed");
    expect(await clickWhen(page!, `document.querySelector('[data-tree-toggle]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.explorer-tree-pane.overlay') !== null`)).toBe(true);
    await page!.evaluate(`window.__origTree = document.querySelector('.explorer-tree-pane');`);
    await checkSame("narrow-overlay");
    await setDesktop(page!, 1280, 800);
    expect(await page!.until(`document.querySelector('.atoms-explorer:not(.narrow-split)') !== null`)).toBe(true);
    await checkSame("wide-split");

    // List view: scrollTop and focused row survive About open -> closed.
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "list" })).status).toBe(200);
    await page!.go(`${origin}/atoms/${listFolderId}`);
    expect(await page!.until(`document.querySelectorAll('[data-list-id]').length >= 10`)).toBe(true);
    const listBefore = await page!.evaluate<{ scrollTop: number; focusedId: string | null }>(`(() => {
      const s = document.querySelector('.vlist');
      s.scrollTop = 360;
      const rows = [...document.querySelectorAll('[data-list-id]')];
      const target = rows[Math.floor(rows.length / 2)];
      target.focus();
      window.__listScroller = s;
      return { scrollTop: s.scrollTop, focusedId: target.dataset.listId ?? null };
    })()`);
    expect(listBefore.focusedId).not.toBeNull();
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await nextFrames(page!, 2);
    const listOpen = await page!.evaluate<{ same: boolean; scrollTop: number; focusedId: string | null }>(`({
      same: document.querySelector('.vlist') === window.__listScroller,
      scrollTop: document.querySelector('.vlist').scrollTop,
      focusedId: document.activeElement?.dataset?.listId ?? null,
    })`);
    expect(listOpen.same).toBe(true);
    expect(Math.abs(listOpen.scrollTop - listBefore.scrollTop)).toBeLessThanOrEqual(2);
    expect(listOpen.focusedId).toBe(listBefore.focusedId);

    // Tiles view: scrollTop survives About closed -> open (same DOM node, zero remount).
    expect(await clickWhen(page!, `document.querySelector('.view-switch-btn[data-view="tiles"]')`)).toBe(true);
    expect(await page!.until(`document.querySelectorAll('[data-tile-id]').length >= 10`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    const tilesBefore = await page!.evaluate<number>(`(() => {
      const s = document.querySelector('.atoms-tiles-pane');
      s.scrollTop = 200;
      window.__tilesScroller = s;
      return s.scrollTop;
    })()`);
    expect(tilesBefore).toBeGreaterThan(50);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await nextFrames(page!, 2);
    const tilesAfter = await page!.evaluate<{ same: boolean; scrollTop: number }>(`({
      same: document.querySelector('.atoms-tiles-pane') === window.__tilesScroller,
      scrollTop: document.querySelector('.atoms-tiles-pane').scrollTop,
    })`);
    expect(tilesAfter.same).toBe(true);
    expect(Math.abs(tilesAfter.scrollTop - tilesBefore)).toBeLessThanOrEqual(2);
  }, 60_000);

  test("UX20: dragging over open editor iframe ends cleanly; Escape from inside editor cancels and restores caret; pointercancel cleans up", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);

    const startW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 140, "up");
    const afterIframeDrop = await page!.evaluate<{ bodyDragging: boolean; iframePe: string; treeW: number }>(`({
      bodyDragging: document.body.classList.contains("split-dragging"),
      iframePe: getComputedStyle(document.querySelector('iframe.app-frame')).pointerEvents,
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
    })`);
    expect(afterIframeDrop.bodyDragging).toBe(false);
    expect(afterIframeDrop.iframePe).not.toBe("none");
    expect(afterIframeDrop.treeW).toBeGreaterThan(startW + 80);

    expect(await clickWhen(page!, `[...document.querySelectorAll('.explorer-bar .explorer-action-btn')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
    let cmReady = false;
    for (let i = 0; i < 40 && !cmReady; i++) {
      cmReady = await evalInAppFrame<boolean>(page!, `Boolean(document.querySelector(".cm-content"))`).catch(() => false);
      // timer-wait: wait for CodeMirror to mount inside sandboxed editor iframe
      if (!cmReady) await Bun.sleep(100);
    }
    expect(cmReady).toBe(true);
    await page!.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    await evalInAppFrame(page!, `document.querySelector(".cm-content").focus();`);
    expect(await page!.until(`document.activeElement?.tagName === "IFRAME"`)).toBe(true);
    await typeInFrame(page!, expr => evalInAppFrame(page!, expr), "draft", { expected: "draft" });

    await dragHandle(page!, '.split-handle[data-split-name="tree"]', -80, "escape");
    const afterEsc = await page!.evaluate<{ bodyDragging: boolean; treeW: number }>(`({
      bodyDragging: document.body.classList.contains("split-dragging"),
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
    })`);
    expect(afterEsc.bodyDragging).toBe(false);
    expect(Math.abs(afterEsc.treeW - afterIframeDrop.treeW)).toBeLessThanOrEqual(2);

    await dispatchChar(page!, "!");
    let landed = false;
    for (let i = 0; i < 20 && !landed; i++) {
      const txt = await evalInAppFrame<string>(page!, `document.querySelector(".cm-content")?.textContent ?? ""`);
      if (txt.includes("draft!")) landed = true;
      // timer-wait: wait for keystroke dispatch into editor iframe
      else await Bun.sleep(50);
    }
    expect(landed).toBe(true);

    await dragHandle(page!, '.split-handle[data-split-name="tree"]', -80, "cancel");
    const afterCancel = await page!.evaluate<{ bodyDragging: boolean; treeW: number }>(`({
      bodyDragging: document.body.classList.contains("split-dragging"),
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
    })`);
    expect(afterCancel.bodyDragging).toBe(false);
    expect(Math.abs(afterCancel.treeW - afterIframeDrop.treeW)).toBeLessThanOrEqual(2);
  }, 60_000);

  test("UX20: ARIA values exist before hover/focus, About label is accurate, ArrowLeft widens About, and Enter fits/Home hits min", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);

    const aria = await page!.evaluate<{ role: string | null; ori: string | null; controlsExists: boolean; min: string | null; now: string | null; max: string | null; text: string | null; label: string | null }>(`(() => {
      const h = document.querySelector('.split-handle[data-split-name="tree"]');
      const cid = h.getAttribute("aria-controls");
      return {
        role: h.getAttribute("role"),
        ori: h.getAttribute("aria-orientation"),
        controlsExists: Boolean(cid && document.getElementById(cid)),
        min: h.getAttribute("aria-valuemin"),
        now: h.getAttribute("aria-valuenow"),
        max: h.getAttribute("aria-valuemax"),
        text: h.getAttribute("aria-valuetext"),
        label: h.getAttribute("aria-label"),
      };
    })()`);
    expect(aria.role).toBe("separator");
    expect(aria.ori).toBe("vertical");
    expect(aria.controlsExists).toBe(true);
    expect(aria.label).toBe("Width of the folders");
    expect(Number.isInteger(Number(aria.min))).toBe(true);
    expect(Number.isInteger(Number(aria.now))).toBe(true);
    expect(Number.isInteger(Number(aria.max))).toBe(true);
    expect(aria.text).toMatch(/^\d+ pixels$/);

    expect(await clickWhen(page!, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="info"]') !== null`)).toBe(true);
    expect(await page!.evaluate<string | null>(`document.querySelector('.split-handle[data-split-name="info"]').getAttribute("aria-label")`)).toBe("Width of About");
    const infoStart = await page!.evaluate<number>(`Math.round(document.querySelector('.atoms-info-pane').getBoundingClientRect().width)`);
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="info"]').focus()`);
    await dispatchKey(page!, "ArrowLeft", "ArrowLeft", 37);
    expect(await page!.until(`Math.round(document.querySelector('.atoms-info-pane').getBoundingClientRect().width) > ${infoStart + 8}`)).toBe(true);

    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    await dispatchKey(page!, "Enter", "Enter", 13);
    await nextFrames(page!, 4);
    await dispatchKey(page!, "Home", "Home", 36);
    expect(await page!.until(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width) <= 178`)).toBe(true);
  }, 45_000);

  test("UX20: print hides split handles and tree wrapper and prints Explorer content full width", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ tree: 26 }))`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('.explorer-content') !== null`)).toBe(true);

    await page!.send("Emulation.setEmulatedMedia", { media: "print" });
    try {
      const pGeo = await page!.evaluate<{ handleDisplay: string; treePaneDisplay: string; contentLeft: number; contentWidth: number; sideDisplay: string }>(`(() => {
        const treePane = document.querySelector('.explorer-tree-pane').parentElement;
        const c = document.querySelector('.explorer-content').getBoundingClientRect();
        return {
          handleDisplay: getComputedStyle(document.querySelector('.split-handle[data-split-name="tree"]')).display,
          treePaneDisplay: getComputedStyle(treePane).display,
          contentLeft: Math.round(c.left),
          contentWidth: Math.round(c.width),
          sideDisplay: getComputedStyle(document.querySelector('.side-bar')).display,
        };
      })()`);
      expect(pGeo.handleDisplay).toBe("none");
      expect(pGeo.treePaneDisplay).toBe("none");
      expect(pGeo.sideDisplay).toBe("none");
      expect(pGeo.contentLeft).toBe(0);
      expect(pGeo.contentWidth).toBeGreaterThanOrEqual(1278);
    } finally {
      await page!.send("Emulation.setEmulatedMedia", { media: "screen" });
    }
  }, 45_000);

  test("UX20: delayed split-drag chunk releases pending press cleanly; waiting pill stays centered over resized content", async () => {
    let holdSplitChunk = true;
    let releaseSplitChunk: () => void = () => {};
    const splitGate = new Promise<void>(r => {
      releaseSplitChunk = r;
    });
    let holdActionsChunk = false;
    let releaseActionsChunk: () => void = () => {};
    const actionsGate = new Promise<void>(r => {
      releaseActionsChunk = r;
    });

    const proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const fwdHeaders = new Headers(req.headers);
        fwdHeaders.set("host", `localhost:${atom!.port}`);
        if (fwdHeaders.has("origin")) fwdHeaders.set("origin", origin);
        const upstream = await fetch(`http://127.0.0.1:${atom!.port}${url.pathname}${url.search}`, {
          method: req.method,
          headers: fwdHeaders,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          redirect: "manual",
        });
        const ct = upstream.headers.get("content-type") ?? "";
        if (url.pathname.startsWith("/chunk-") && url.pathname.endsWith(".js") && ct.includes("javascript")) {
          const text = await upstream.text();
          if (holdSplitChunk && text.includes("split-animating")) await splitGate;
          if (holdActionsChunk && text.includes("bin.not_allowed")) await actionsGate;
          const headers = new Headers(upstream.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          return new Response(text, { status: upstream.status, headers });
        }
        return upstream;
      },
    });
    const proxyOrigin = `http://localhost:${proxy.port}`;
    const p2 = await openChrome(chrome!, { finePointer: true });
    try {
      await signInPage(p2, proxyOrigin);
      await setDesktop(p2, 1280, 800);
      await p2.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ tree: 25 }))`);
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
      // Hold changing-actions BEFORE Explorer loads so idle prefetch cannot bypass the waiting overlay check.
      holdActionsChunk = true;
      await openExplorerOnNote(p2, proxyOrigin);

      await p2.evaluate(`(() => {
        const h = document.querySelector('.split-handle[data-split-name="tree"]');
        const r = h.getBoundingClientRect();
        const x = r.left + r.width / 2;
        h.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: x, clientY: 60 }));
        h.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: x + 80, clientY: 60 }));
        h.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: x + 80, clientY: 60 }));
      })()`);
      holdSplitChunk = false;
      releaseSplitChunk();
      // timer-wait: allow released chunk promise to settle and prove no stuck drag begins
      await Bun.sleep(150);
      const afterPending = await p2.evaluate<{ bodyDrag: boolean; handleDrag: boolean }>(`({
        bodyDrag: document.body.classList.contains("split-dragging"),
        handleDrag: document.querySelector('.split-handle[data-split-name="tree"]').classList.contains("dragging"),
      })`);
      expect(afterPending).toEqual({ bodyDrag: false, handleDrag: false });

      const beforeDrag = await p2.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
      await dragHandle(p2, '.split-handle[data-split-name="tree"]', 60, "up");
      const afterDrag = await p2.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
      expect(afterDrag).toBeGreaterThan(beforeDrag + 30);

      await p2.evaluate(`(() => {
        const r = document.querySelector('[data-tree-id="${noteId}"]');
        const rc = r.getBoundingClientRect();
        r.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 60, clientY: rc.top + 12 }));
      })()`);
      expect(await clickWhen(p2, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      expect(await p2.until(`document.querySelector('.actions-waiting-overlay') !== null`)).toBe(true);
      await nextFrames(p2, 2);
      const centers = await p2.evaluate<{ overlayC: number; contentC: number; treeR: number; overlayL: number }>(`(() => {
        const o = document.querySelector('.actions-waiting-overlay').getBoundingClientRect();
        const c = document.querySelector('.explorer-content').getBoundingClientRect();
        const t = document.querySelector('.explorer-tree-pane').getBoundingClientRect();
        return { overlayC: (o.left + o.right) / 2, contentC: (c.left + c.right) / 2, treeR: t.right, overlayL: o.left };
      })()`);
      expect(centers.overlayL).toBeGreaterThanOrEqual(centers.treeR);
      expect(Math.abs(centers.overlayC - centers.contentC)).toBeLessThanOrEqual(4);
    } finally {
      holdSplitChunk = false;
      releaseSplitChunk();
      holdActionsChunk = false;
      releaseActionsChunk();
      await p2.close();
      proxy.stop(true);
    }
  }, 60_000);

  test("UX20: corrupt localStorage never breaks; touch hides dividers in a separate touch browser", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.setItem("atom.panes", "{bad json")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    const wCorrupt = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(Math.abs(wCorrupt - 260)).toBeLessThanOrEqual(2);

    // Touch check uses its own browser so the fine-pointer browser never turns touch emulation on.
    const touchPage = await openChrome(chrome!);
    try {
      await touchPage.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await touchPage.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "hover", value: "none" },
          { name: "pointer", value: "coarse" },
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await signInPage(touchPage, origin);
      await resize(touchPage, { width: 820, height: 1180, mobile: true }, shellReady(1180));
      await openExplorerOnNote(touchPage, origin);
      const touchHandleDisplay = await touchPage.evaluate<string>(`getComputedStyle(document.querySelector('.split-handle[data-split-name="tree"]')).display`);
      expect(touchHandleDisplay).toBe("none");
    } finally {
      await touchPage.close();
    }
  }, 60_000);
});

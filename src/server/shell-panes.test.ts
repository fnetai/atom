// UX1, UX4, UX7, UX23, MK8: end-to-end Chrome tests for resizable Atoms panes (Explorer tree and About),
// using real mouse input (`Input.dispatchMouseEvent`) for every drag and covering persistence with zero
// first-paint jump and matching initial ARIA, CSS clamp bounds (800 px squeezed, 820 px stuck), 2 px jitter
// and unchanged-width drags leaving stored widths untouched, iframe `pointer-events: none` from press
// through release, frame alignment in Explorer (1,000 px and 1,280 px) and Open view, `Escape` / window
// blur / About close / `pointercancel` cleanup, focus restore vs blur when nothing had focus, resize keys
// ignored mid-drag, `Enter` and double-click auto-fit/reset values, `End` max bound, `pagehide` flush,
// narrow `KeyValue` stacking inside About at 15 rem, tree `"…"` overlay fade and narrow `"Draft"` dot,
// touch tree `"…"` visibility, print layout, delayed lazy chunk press-before-arrival, waiting pill
// centering, corrupt `localStorage`, and zero width network writes.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import {
  chromeOf,
  clickWhen,
  expectFocus,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  shellReady,
  showPasswordSignIn,
  typeInFrame,
  type Page,
} from "./testing/chrome";
import {
  dragSplitHandle as dragHandle,
  handlePoint,
  mouseMoveSteps,
  pressAnimatedHandle,
  releaseAnimatedHandle,
  widenPaneAnimations,
} from "./testing/panes";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX23: CI has no Chrome to check resizable panes with");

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

async function assertFrameAligned(p: Page, label: string): Promise<void> {
  await nextFrames(p, 3);
  const g = await p.evaluate<{ boxL: number; boxW: number; frL: number; frW: number; diffL: number; diffW: number } | null>(`(() => {
    const b = document.querySelector('.app-frame-box');
    const f = document.querySelector('iframe.app-frame');
    if (!b || !f) return null;
    const br = b.getBoundingClientRect();
    const fr = f.getBoundingClientRect();
    return {
      boxL: Math.round(br.left),
      boxW: Math.round(br.width),
      frL: Math.round(fr.left),
      frW: Math.round(fr.width),
      diffL: Math.abs(br.left - fr.left),
      diffW: Math.abs(br.width - fr.width),
    };
  })()`);
  expect(g, label).not.toBeNull();
  expect(g!.diffL, `${label} left box=${g!.boxL} frame=${g!.frL}`).toBeLessThanOrEqual(1);
  expect(g!.diffW, `${label} width box=${g!.boxW} frame=${g!.frW}`).toBeLessThanOrEqual(1);
}

async function openExplorerOnNote(p: Page, targetOrigin: string): Promise<void> {
  await p.go(`${targetOrigin}/atoms/${noteId}`);
  expect(await p.until(`document.querySelector('.view-switch-btn[data-view="explorer"]') !== null`)).toBe(true);
  expect(await clickWhen(p, `document.querySelector('.view-switch-btn[data-view="explorer"]')`)).toBe(true);
  expect(await p.until(`document.querySelector('.explorer-tree-pane') !== null && document.querySelector('.split-handle[data-split-name="tree"]') !== null`)).toBe(true);
  // The note's frame comes after the tree: a press or a focus before it is there is of a page still being made.
  expect(await p.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
  await assertFrameAligned(p, "the note beside the tree");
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

describe("resizable Atoms panes (UX1, UX4, UX7, UX23, MK8)", () => {
  if (chrome === null) return;

  test("UX23: drag persists tree width across reload with zero first-paint jump, matching initial aria-valuenow, and zero width network writes", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await page!.go(`${origin}/atoms/${rootDir}`);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="tree"]') !== null`)).toBe(true);

    await page!.evaluate(`(() => {
      window.__paneFetches = [];
      const orig = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url ? input.url : String(input));
        const method = (init && init.method ? init.method : "GET").toUpperCase();
        const body = init && typeof init.body === "string" ? init.body : "";
        window.__paneFetches.push({ method, url, body });
        return orig(input, init);
      };
    })()`);
    const beforeW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 100, { mode: "up" });
    const afterW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(afterW).toBeGreaterThan(beforeW + 60);
    expect(await page!.evaluate<boolean>(`document.body.classList.contains("split-dragging")`)).toBe(false);

    const fetches = await page!.evaluate<Array<{ method: string; url: string; body: string }>>(`window.__paneFetches`);
    const writes = fetches.filter(f => f.method !== "GET" || f.url.includes("panes") || f.body.includes("tree") || f.body.includes("panes"));
    expect(writes).toEqual([]);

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
      expect(await page!.until(`document.querySelector('.explorer-tree-pane') !== null && document.querySelector('.split-handle[data-split-name="tree"]') !== null`)).toBe(true);
      await nextFrames(page!, 3);
      const reloadInfo = await page!.evaluate<{ widths: number[]; finalW: number; ariaNow: number }>(`({
        widths: window.__firstTreeWidths.slice(0, 5),
        finalW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
        ariaNow: Number(document.querySelector('.split-handle[data-split-name="tree"]').getAttribute("aria-valuenow")),
      })`);
      expect(Math.abs(reloadInfo.finalW - afterW)).toBeLessThanOrEqual(2);
      expect(Math.abs(reloadInfo.ariaNow - reloadInfo.finalW)).toBeLessThanOrEqual(1);
      if (reloadInfo.widths.length > 0) {
        expect(Math.abs(reloadInfo.widths[0]! - reloadInfo.finalW)).toBeLessThanOrEqual(2);
      }
    } finally {
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: probe.identifier }).catch(() => {});
    }
  }, 45_000);

  test("UX23: squeezed 800 px window and stuck 820 px limits keep stored widths intact; 2 px jitter and round-trip drag write nothing", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);

    // Zero-movement click leaves focus on the divider and writes nothing; 2 px jitter also writes nothing.
    await page!.evaluate(`document.querySelector('button[aria-label="Info"]')?.focus()`);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 0, { mode: "up" });
    await expectFocus(page!, `document.activeElement?.matches('.split-handle[data-split-name="tree"]') === true`);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 2, { mode: "up", steps: 1 });
    expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`)).toBeNull();
    expect(await page!.evaluate<string>(`document.querySelector('.explorer-tree-pane').parentElement.style.getPropertyValue("--split-w")`)).toBe("");

    // Round-trip drag out and back writes nothing.
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 80, { mode: "up", roundTrip: true });
    expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`)).toBeNull();

    // Open About panel so all 3 panes sit side by side.
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);

    // Drag tree 2000 px right: content must still hold >= 420 px (26.25 rem) and tree must never close.
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 2000, { mode: "up" });
    const widest = await page!.evaluate<{ treeW: number; contentW: number; infoW: number }>(`({
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
      contentW: Math.round(document.querySelector('.explorer-content').getBoundingClientRect().width),
      infoW: Math.round(document.querySelector('.atoms-info-pane').getBoundingClientRect().width),
    })`);
    expect(widest.treeW).toBeGreaterThanOrEqual(175);
    expect(widest.contentW).toBeGreaterThanOrEqual(419);
    expect(widest.infoW).toBeGreaterThanOrEqual(239);

    // Drag tree 2000 px left: stays >= --pane-min (176 px), never closes.
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', -2000, { mode: "up" });
    const least = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(least).toBeGreaterThanOrEqual(175);

    // Squeezed at 800 px with stored width 26 rem (416 px is squeezed here): jitter, drag into limit, and ArrowRight keep 26.
    await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ tree: 26 }))`);
    await openExplorerOnNote(page!, origin);
    await setDesktop(page!, 800, 800);
    const squeezedW = await page!.evaluate<{ treeW: number; contentW: number }>(`({
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
      contentW: Math.round(document.querySelector('.explorer-content').getBoundingClientRect().width),
    })`);
    expect(squeezedW.treeW).toBeLessThan(400);
    expect(squeezedW.contentW).toBeGreaterThanOrEqual(419);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 1, { mode: "up", steps: 1 });
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 80, { mode: "up" });
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    await dispatchKey(page!, "ArrowRight", "ArrowRight", 39);
    await nextFrames(page!, 2);
    expect(await page!.evaluate<number>(`JSON.parse(localStorage.getItem("atom.panes")).tree`)).toBe(26);
    await setDesktop(page!, 1440, 900);
    const restored = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(Math.abs(restored - 416)).toBeLessThanOrEqual(2);

    // Stuck limits at 820 px with both tree and About open: max <= min, aria-disabled="true", cursor default, drags write nothing.
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await setDesktop(page!, 820, 800);
    await openExplorerOnNote(page!, origin);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await nextFrames(page!, 3);
    const stuck = await page!.evaluate<{ treeDis: string | null; treeCur: string; infoDis: string | null; infoCur: string }>(`(() => {
      const th = document.querySelector('.split-handle[data-split-name="tree"]');
      const ih = document.querySelector('.split-handle[data-split-name="info"]');
      return {
        treeDis: th.getAttribute("aria-disabled"),
        treeCur: getComputedStyle(th).cursor,
        infoDis: ih.getAttribute("aria-disabled"),
        infoCur: getComputedStyle(ih).cursor,
      };
    })()`);
    expect(stuck).toEqual({ treeDis: "true", treeCur: "default", infoDis: "true", infoCur: "default" });
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 60, { mode: "up" });
    await dragHandle(page!, '.split-handle[data-split-name="info"]', -60, { mode: "up" });
    expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`)).toBeNull();

    // Pressing a disabled divider with the mouse never steals focus from the open editor.
    expect(await page!.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-bar-actions .explorer-action-btn')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-bar-actions .explorer-action-btn')?.textContent?.trim() === "Done"`)).toBe(true);
    let cm820 = false;
    for (let i = 0; i < 40 && !cm820; i++) {
      // timer-wait: allow newly adopted edit frame to finish swapping in before attaching
      await Bun.sleep(100);
      cm820 = await evalInAppFrame<boolean>(page!, `Boolean(document.querySelector(".cm-content"))`).catch(() => false);
    }
    expect(cm820).toBe(true);
    await page!.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    await evalInAppFrame(page!, `document.querySelector(".cm-content").focus();`);
    expect(await page!.until(`document.activeElement?.tagName === "IFRAME"`)).toBe(true);
    await typeInFrame(page!, expr => evalInAppFrame(page!, expr), "keep", { expected: "keep" });
    const stuckPt = await handlePoint(page!, '.split-handle[data-split-name="tree"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: stuckPt.x, y: stuckPt.y, button: "left", buttons: 1, clickCount: 1 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: stuckPt.x, y: stuckPt.y, button: "left", buttons: 0, clickCount: 1 });
    await nextFrames(page!, 2);
    await expectFocus(page!, `document.activeElement?.tagName === "IFRAME"`);
    await dispatchChar(page!, "_");
    await dispatchChar(page!, "o");
    await dispatchChar(page!, "k");
    let keptText = false;
    for (let i = 0; i < 20 && !keptText; i++) {
      keptText = (await evalInAppFrame<string>(page!, `document.querySelector(".cm-content")?.textContent ?? ""`)).includes("keep_ok");
      // timer-wait: wait for keystrokes dispatched into editor iframe
      if (!keptText) await Bun.sleep(50);
    }
    expect(keptText).toBe(true);
    await setDesktop(page!, 1280, 800);
  }, 60_000);

  test("UX23: About, tree hide/show, and narrow/wide transitions never remount open editor or List/Tiles scroll", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);
    expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-bar-actions .explorer-action-btn')].find(b => b.textContent?.trim() === "Continue draft")`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-bar-actions .explorer-action-btn')?.textContent?.trim() === "Done"`)).toBe(true);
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

    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await checkSame("about-open");
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    await checkSame("about-closed");

    expect(await clickWhen(page!, `document.querySelector('[data-tree-toggle]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.explorer-tree-pane') === null`)).toBe(true);
    await checkSame("tree-hidden");
    expect(await clickWhen(page!, `document.querySelector('[data-tree-toggle]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.explorer-tree-pane') !== null`)).toBe(true);
    await checkSame("tree-shown");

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

    // SC1: narrower than 700 px it is what a phone reads, and wide again it is beside its tree: the same frame, with its text.
    const across = async (how: string, same: (label: string) => Promise<void>) => {
      for (const [label, width, ready] of [
        ["phone", 600, `document.querySelector(".phone-read") !== null && document.querySelector(".atoms-explorer") === null`],
        ["wide again", 1280, `document.querySelector(".explorer-tree-pane") !== null && document.querySelector(".open-surface") === null`],
      ] as const) {
        await setDesktop(page!, width, 800);
        expect([how, label, await page!.until(ready)]).toEqual([how, label, true]);
        await nextFrames(page!, 2);
        expect([how, label, await page!.evaluate<boolean>(`document.querySelector("iframe.app-frame") === window.__origFrame`)]).toEqual([how, label, true]);
        await same(`${how}, ${label}`);
      }
    };
    await across("edited, by link", async label => {
      const kept = await evalInAppFrame<{ mark: number; text: string }>(page!, `({ mark: window.__sameEditor, text: document.querySelector(".cm-content")?.textContent ?? "" })`);
      expect([label, kept.mark, kept.text.includes("UNSAVED_KEEP")]).toEqual([label, 1, true]);
    });
    // Edited, with several rows selected in the tree: the text stays, and the selection is let go.
    const several = `document.querySelectorAll('.explorer-tree-pane [aria-selected="true"]').length`;
    await page!.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.explorer-tree-pane [data-tree-id]')].filter(r => r.getAttribute("aria-selected") !== "true").slice(0, 2);
      for (const r of rows) r.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
    })()`);
    expect(await page!.until(`${several} >= 2`)).toBe(true);
    await across("edited, rows selected", async label => {
      const kept = await evalInAppFrame<{ mark: number; text: string }>(page!, `({ mark: window.__sameEditor, text: document.querySelector(".cm-content")?.textContent ?? "" })`);
      expect([label, kept.mark, kept.text.includes("UNSAVED_KEEP")]).toEqual([label, 1, true]);
    });
    expect(await page!.evaluate<number>(several)).toBe(1);
    // Read, chosen in the tree; the phone's way back then leads to its folder.
    const treeFile = (await atom!.kernel.create({ parent_id: listFolderId, doc: { name: "a-across.md", type: "atom.file.markdown", text: "across\n" } })).id;
    await page!.go(`${origin}/atoms/${listFolderId}`);
    expect(await clickWhen(page!, `document.querySelector('[data-tree-id="${treeFile}"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('iframe.app-frame[data-frame-state="shown"]') !== null`)).toBe(true);
    await page!.evaluate(`window.__origFrame = document.querySelector("iframe.app-frame")`);
    await across("read, chosen in the tree", async () => {});
    await setDesktop(page!, 600, 800);
    expect(await page!.until(`document.querySelector(".phone-read") !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector(".top-bar .back")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".phone-read") === null && location.pathname === "/atoms/${listFolderId}"`)).toBe(true);
    // Opened from the phone's list it is a step of its own: wide, it stays in the Open surface, and Back leads to its folder.
    expect(await clickWhen(page!, `[...document.querySelectorAll(".atoms-phone-list .phone-atom-row")].find(r => r.textContent?.includes("a-across.md"))`)).toBe(true);
    expect(await page!.until(`document.querySelector(".phone-read") !== null`)).toBe(true);
    await setDesktop(page!, 1280, 800);
    expect(await page!.until(`document.querySelector(".open-surface") !== null && document.querySelector(".explorer-tree-pane") === null`)).toBe(true);
    await page!.evaluate(`history.back()`);
    expect(await page!.until(`document.querySelector(".open-surface") === null && document.querySelector(".explorer-tree-pane") !== null && location.pathname === "/atoms/${listFolderId}"`)).toBe(true);
    await atom!.kernel.remove(treeFile);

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
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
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
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    const tilesBefore = await page!.evaluate<number>(`(() => {
      const s = document.querySelector('.atoms-tiles-pane');
      s.scrollTop = 200;
      window.__tilesScroller = s;
      return s.scrollTop;
    })()`);
    expect(tilesBefore).toBeGreaterThan(50);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await nextFrames(page!, 2);
    const tilesAfter = await page!.evaluate<{ same: boolean; scrollTop: number }>(`({
      same: document.querySelector('.atoms-tiles-pane') === window.__tilesScroller,
      scrollTop: document.querySelector('.atoms-tiles-pane').scrollTop,
    })`);
    expect(tilesAfter.same).toBe(true);
    expect(Math.abs(tilesAfter.scrollTop - tilesBefore)).toBeLessThanOrEqual(2);
  }, 60_000);

  test("UX23: real drag disables iframe pointer-events, keeps frame aligned across panes, ignores keys mid-drag, and blurs when nothing had focus", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ info: 30 }))`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await assertFrameAligned(page!, "1280-initial-about-30");

    // Drag with nothing focused -> frame pointer-events is none mid-drag, divider blurs on release.
    await page!.evaluate(`document.activeElement?.blur()`);
    const startW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 140, {
      mode: "up",
      midCheck: async () => {
        const mid = await page!.evaluate<{ bodyDragging: boolean; handleDragging: boolean; iframePe: string }>(`({
          bodyDragging: document.body.classList.contains("split-dragging"),
          handleDragging: document.querySelector('.split-handle[data-split-name="tree"]').classList.contains("dragging"),
          iframePe: getComputedStyle(document.querySelector('iframe.app-frame')).pointerEvents,
        })`);
        expect(mid).toEqual({ bodyDragging: true, handleDragging: true, iframePe: "none" });
      },
    });
    const afterDrag = await page!.evaluate<{ bodyDragging: boolean; iframePe: string; treeW: number; focusedHandle: boolean }>(`({
      bodyDragging: document.body.classList.contains("split-dragging"),
      iframePe: getComputedStyle(document.querySelector('iframe.app-frame')).pointerEvents,
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
      focusedHandle: document.activeElement?.classList?.contains("split-handle") === true,
    })`);
    expect(afterDrag.bodyDragging).toBe(false);
    expect(afterDrag.iframePe).not.toBe("none");
    expect(afterDrag.treeW).toBeGreaterThan(startW + 80);
    expect(afterDrag.focusedHandle).toBe(false);
    await assertFrameAligned(page!, "1280-after-drag");

    // Six ArrowRight presses, Home, End, Enter fit, second Enter reset keep the frame aligned.
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    for (let i = 0; i < 6; i++) await dispatchKey(page!, "ArrowRight", "ArrowRight", 39);
    await assertFrameAligned(page!, "1280-after-arrow-right");
    await dispatchKey(page!, "Home", "Home", 36);
    await assertFrameAligned(page!, "1280-after-home");
    await dispatchKey(page!, "End", "End", 35);
    await assertFrameAligned(page!, "1280-after-end");
    await dispatchKey(page!, "Enter", "Enter", 13);
    await assertFrameAligned(page!, "1280-after-fit");
    await dispatchKey(page!, "Enter", "Enter", 13);
    await assertFrameAligned(page!, "1280-after-reset");

    // Animated fit with motion allowed keeps frame and box aligned in every sampled animation frame.
    await page!.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    });
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    const animResult = await page!.evaluate<{ sawAnimating: boolean; frames: number; maxDiffL: number; maxDiffW: number; boxLefts: number[] }>(`(async () => {
      const h = document.querySelector('.split-handle[data-split-name="tree"]');
      h.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      let sawAnimating = false;
      let maxDiffL = 0;
      let maxDiffW = 0;
      const boxLefts = [];
      for (let i = 0; i < 12; i++) {
        // Sample after rAF + ResizeObserver flush so both animation sync and ResizeObserver have run for this frame.
        await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
        if (document.querySelector('.split-pane.split-animating')) sawAnimating = true;
        const b = document.querySelector('.app-frame-box')?.getBoundingClientRect();
        const f = document.querySelector('iframe.app-frame')?.getBoundingClientRect();
        if (b) boxLefts.push(b.left);
        if (b && f) {
          maxDiffL = Math.max(maxDiffL, Math.abs(b.left - f.left));
          maxDiffW = Math.max(maxDiffW, Math.abs(b.width - f.width));
        }
      }
      return { sawAnimating, frames: 12, maxDiffL, maxDiffW, boxLefts };
    })()`);
    expect(animResult.sawAnimating).toBe(true);
    expect(animResult.boxLefts.length).toBeGreaterThan(1);
    const minBoxL = Math.min(...animResult.boxLefts);
    const maxBoxL = Math.max(...animResult.boxLefts);
    expect(maxBoxL - minBoxL, `expected .app-frame-box to move during animated fit, got lefts=${animResult.boxLefts.map(n => Math.round(n)).join(",")}`).toBeGreaterThan(20);
    expect(animResult.maxDiffL).toBeLessThanOrEqual(1);
    expect(animResult.maxDiffW).toBeLessThanOrEqual(1);
    await page!.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    await assertFrameAligned(page!, "1280-after-animated-fit");

    // 1,000 px with no chosen width and About open: frame stays aligned across ArrowRight/Home.
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await setDesktop(page!, 1000, 800);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    await assertFrameAligned(page!, "1000-initial");
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    for (let i = 0; i < 6; i++) await dispatchKey(page!, "ArrowRight", "ArrowRight", 39);
    await assertFrameAligned(page!, "1000-after-arrow-right");
    await dispatchKey(page!, "Home", "Home", 36);
    await assertFrameAligned(page!, "1000-after-home");

    // Open view with About open: frame aligns across About drag and pointer-events is none mid-drag.
    await setDesktop(page!, 1280, 800);
    await page!.go(`${origin}/atoms/${noteId}`);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="info"]') !== null`)).toBe(true);
    expect(await page!.until(`(() => {
      const b = document.querySelector('.app-frame-box')?.getBoundingClientRect();
      const f = document.querySelector('iframe.app-frame')?.getBoundingClientRect();
      return Boolean(b && f && Math.abs(b.left - f.left) <= 1 && Math.abs(b.width - f.width) <= 1);
    })()`)).toBe(true);
    await nextFrames(page!, 2);
    await dragHandle(page!, '.split-handle[data-split-name="info"]', -80, {
      mode: "up",
      midCheck: async () => {
        expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector('iframe.app-frame')).pointerEvents`)).toBe("none");
      },
    });
    await assertFrameAligned(page!, "open-view-after-about-drag");

    // Escape from inside editor cancels and restores caret; resize key mid-drag is ignored; window blur and About close clean up.
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);
    const baseW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(baseW).toBeGreaterThan(220);
    expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-bar-actions .explorer-action-btn')].find(b => b.textContent?.trim() === "Continue draft")`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-bar-actions .explorer-action-btn')?.textContent?.trim() === "Done"`)).toBe(true);
    let cmReady = false;
    for (let i = 0; i < 40 && !cmReady; i++) {
      // timer-wait: wait for CodeMirror to mount inside sandboxed editor iframe
      await Bun.sleep(100);
      cmReady = await evalInAppFrame<boolean>(page!, `Boolean(document.querySelector(".cm-content"))`).catch(() => false);
    }
    expect(cmReady).toBe(true);
    await page!.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    await evalInAppFrame(page!, `document.querySelector(".cm-content").focus();`);
    expect(await page!.until(`document.activeElement?.tagName === "IFRAME"`)).toBe(true);
    await typeInFrame(page!, expr => evalInAppFrame(page!, expr), "draft", { expected: "draft" });

    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 80, {
      mode: "escape",
      midCheck: async () => {
        const midW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
        expect(midW).toBeGreaterThanOrEqual(baseW + 40);
        await dispatchKey(page!, "ArrowRight", "ArrowRight", 39);
      },
    });
    const afterEsc = await page!.evaluate<{ bodyDragging: boolean; treeW: number; stored: string | null }>(`({
      bodyDragging: document.body.classList.contains("split-dragging"),
      treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
      stored: localStorage.getItem("atom.panes"),
    })`);
    expect(afterEsc.bodyDragging).toBe(false);
    expect(Math.abs(afterEsc.treeW - baseW)).toBeLessThanOrEqual(2);
    expect(afterEsc.stored).toBeNull();

    await dispatchChar(page!, "!");
    let landed = false;
    for (let i = 0; i < 20 && !landed; i++) {
      const txt = await evalInAppFrame<string>(page!, `document.querySelector(".cm-content")?.textContent ?? ""`);
      if (txt.includes("draft!")) landed = true;
      // timer-wait: wait for keystroke dispatch into editor iframe
      else await Bun.sleep(50);
    }
    expect(landed).toBe(true);

    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 80, {
      mode: "blur",
      midCheck: async () => {
        const midW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
        expect(midW).toBeGreaterThanOrEqual(baseW + 40);
      },
    });
    expect(await page!.evaluate<boolean>(`document.body.classList.contains("split-dragging")`)).toBe(false);
    expect(Math.abs((await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`)) - baseW)).toBeLessThanOrEqual(2);
    expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`)).toBeNull();

    await dragHandle(page!, '.split-handle[data-split-name="tree"]', 60, { mode: "cancel" });
    expect(await page!.evaluate<boolean>(`document.body.classList.contains("split-dragging")`)).toBe(false);

    // Closing About while dragging About divider cleans up body.split-dragging cleanly.
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="info"]') !== null`)).toBe(true);
    const ip = await handlePoint(page!, '.split-handle[data-split-name="info"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: ip.x, y: ip.y, button: "left", buttons: 1, clickCount: 1 });
    await mouseMoveSteps(page!, ip.x, ip.x - 40, ip.y, 3);
    expect(await page!.evaluate<boolean>(`document.body.classList.contains("split-dragging")`)).toBe(true);
    await page!.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: ip.x - 40, y: ip.y, button: "left", buttons: 0, clickCount: 1 });
    await nextFrames(page!, 2);
    expect(await page!.evaluate<boolean>(`document.body.classList.contains("split-dragging")`)).toBe(false);
  }, 60_000);

  test("UX23: ARIA values update with About/resize, Enter and dblclick fit/reset, End hits max, and pagehide flushes width", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);

    const ariaBefore = await page!.evaluate<{ role: string | null; ori: string | null; controlsExists: boolean; min: number; now: number; max: number; text: string | null; label: string | null }>(`(() => {
      const h = document.querySelector('.split-handle[data-split-name="tree"]');
      const cid = h.getAttribute("aria-controls");
      return {
        role: h.getAttribute("role"),
        ori: h.getAttribute("aria-orientation"),
        controlsExists: Boolean(cid && document.getElementById(cid)),
        min: Number(h.getAttribute("aria-valuemin")),
        now: Number(h.getAttribute("aria-valuenow")),
        max: Number(h.getAttribute("aria-valuemax")),
        text: h.getAttribute("aria-valuetext"),
        label: h.getAttribute("aria-label"),
      };
    })()`);
    expect(ariaBefore.role).toBe("separator");
    expect(ariaBefore.ori).toBe("vertical");
    expect(ariaBefore.controlsExists).toBe(true);
    expect(ariaBefore.label).toBe("Width of the folders");
    expect(Number.isInteger(ariaBefore.min)).toBe(true);
    expect(Number.isInteger(ariaBefore.now)).toBe(true);
    expect(ariaBefore.text).toMatch(/^\d+ pixels$/);

    // Opening About tightens tree aria-valuemax; closing widens it again.
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="info"]') !== null`)).toBe(true);
    await nextFrames(page!, 2);
    const maxWithAbout = await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="tree"]').getAttribute("aria-valuemax"))`);
    expect(maxWithAbout).toBeLessThan(ariaBefore.max - 150);
    expect(await page!.evaluate<string | null>(`document.querySelector('.split-handle[data-split-name="info"]').getAttribute("aria-label")`)).toBe("Width of Info");
    const infoStart = await page!.evaluate<number>(`Math.round(document.querySelector('.atoms-info-pane').getBoundingClientRect().width)`);
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="info"]').focus()`);
    await dispatchKey(page!, "ArrowLeft", "ArrowLeft", 37);
    expect(await page!.until(`Math.round(document.querySelector('.atoms-info-pane').getBoundingClientRect().width) > ${infoStart + 8}`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    await nextFrames(page!, 2);
    expect(await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="tree"]').getAttribute("aria-valuemax"))`)).toBeGreaterThan(maxWithAbout + 150);

    // Enter fits the long chosen row whole, second Enter resets to default and clears storage.
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    await dispatchKey(page!, "Enter", "Enter", 13);
    await nextFrames(page!, 3);
    const afterEnterFit = await page!.evaluate<{ treeW: number; trunc: number }>(`(() => {
      const n = [...document.querySelectorAll('.tree-row .tree-name')].find(el => el.textContent?.includes("Very Long Quarterly Planning Note.md"));
      return { treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width), trunc: n ? n.scrollWidth - n.clientWidth : 999 };
    })()`);
    expect(afterEnterFit.treeW).toBeGreaterThan(280);
    expect(afterEnterFit.trunc).toBeLessThanOrEqual(1);
    await dispatchKey(page!, "Enter", "Enter", 13);
    await nextFrames(page!, 3);
    expect(Math.abs((await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`)) - 260)).toBeLessThanOrEqual(2);

    // Double-click also fits and resets.
    const tp = await handlePoint(page!, '.split-handle[data-split-name="tree"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tp.x, y: tp.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tp.x, y: tp.y, button: "left", clickCount: 2 });
    await nextFrames(page!, 3);
    const afterDblFit = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    expect(afterDblFit).toBeGreaterThan(280);
    const tp2 = await handlePoint(page!, '.split-handle[data-split-name="tree"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tp2.x, y: tp2.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tp2.x, y: tp2.y, button: "left", clickCount: 2 });
    await nextFrames(page!, 3);
    expect(Math.abs((await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`)) - 260)).toBeLessThanOrEqual(2);

    // End hits aria-valuemax; Home hits aria-valuemin.
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    const maxNow = await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="tree"]').getAttribute("aria-valuemax"))`);
    await dispatchKey(page!, "End", "End", 35);
    await nextFrames(page!, 2);
    expect(Math.abs((await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`)) - maxNow)).toBeLessThanOrEqual(2);
    await dispatchKey(page!, "Home", "Home", 36);
    await nextFrames(page!, 2);
    expect(await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`)).toBeLessThanOrEqual(178);

    // ArrowRight followed immediately by reload (< 300 ms) persists via pagehide flush.
    await page!.go(`${origin}/atoms/${rootDir}`);
    expect(await page!.until(`document.querySelector('.explorer-tree-pane') !== null && document.querySelector('.split-handle[data-split-name="tree"]') !== null`)).toBe(true);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    const beforePagehideW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    await page!.evaluate(`document.querySelector('.split-handle[data-split-name="tree"]').focus()`);
    await dispatchKey(page!, "ArrowRight", "ArrowRight", 39);
    // The first divider key may still wait for its piece.
    expect(await page!.until(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width) > ${beforePagehideW + 8}`)).toBe(true);
    const expectedW = await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
    await page!.reload();
    expect(await page!.until(`document.querySelector('.explorer-tree-pane') !== null`)).toBe(true);
    expect(Math.abs((await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`)) - expectedW)).toBeLessThanOrEqual(2);
  }, 60_000);

  test("UX7, MK8: tree overlay '…' sits over name end, Draft collapses to a dot at narrow width, and narrow About stacks KeyValue", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ tree: 11, info: 15 }))`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') !== null`)).toBe(true);
    expect(await page!.until(`document.querySelector('.tree-row[data-tree-id]') !== null`)).toBe(true);
    await page!.evaluate(`(() => { const r = document.querySelector('.tree-row[data-tree-id="${rootDir}"][aria-expanded="false"]'); if (r) r.click(); })()`);
    expect(await clickWhen(page!, `(() => { const el = document.querySelector('[data-tree-id="${noteId}"]'); if (el) el.scrollIntoView({ block: 'nearest' }); return el; })()`)).toBe(true);
    expect(await page!.until(`document.querySelector('iframe.app-frame') !== null`)).toBe(true);
    await nextFrames(page!, 2);

    // Non-draft tree row's "…" button is absolute, lies over the end of .tree-name, and carries a rendered linear-gradient fade ::before.
    const dotsGeo = await page!.evaluate<{ pos: string; dotsLeft: number; nameRight: number; hasDraft: boolean; fadeBg: string; fadeDisplay: string; fadeContent: string; fadeVisibility: string }>(`(() => {
      const row = [...document.querySelectorAll('.tree-row')].find(r => !r.classList.contains('tree-bin-row') && !r.querySelector('.tree-draft') && r.querySelector('.row-dots-btn'));
      const btn = row.querySelector('.row-dots-btn');
      const dots = btn.getBoundingClientRect();
      const name = row.querySelector('.tree-name').getBoundingClientRect();
      const before = getComputedStyle(btn, '::before');
      return {
        pos: getComputedStyle(btn).position,
        dotsLeft: dots.left,
        nameRight: name.right,
        hasDraft: Boolean(row.querySelector('.tree-draft')),
        fadeBg: before.backgroundImage,
        fadeDisplay: before.display,
        fadeContent: before.content,
        fadeVisibility: before.visibility,
      };
    })()`);
    expect(dotsGeo.hasDraft).toBe(false);
    expect(dotsGeo.pos).toBe("absolute");
    expect(dotsGeo.dotsLeft).toBeLessThan(dotsGeo.nameRight + 1);
    expect(dotsGeo.fadeDisplay).not.toBe("none");
    expect(dotsGeo.fadeContent).not.toBe("none");
    expect(dotsGeo.fadeVisibility).not.toBe("hidden");
    expect(dotsGeo.fadeBg).toContain("linear-gradient");

    // Narrow About (15 rem = 240 px) stacks label above value for every KeyValue row.
    const kv = await page!.evaluate<{ total: number; bad: number }>(`(() => {
      const rows = [...document.querySelectorAll('.atoms-info-pane .field-row')];
      let bad = 0;
      for (const r of rows) {
        const dt = r.querySelector('dt');
        const dd = r.querySelector('dd');
        if (!dt || !dd) continue;
        if (dd.getBoundingClientRect().top < dt.getBoundingClientRect().bottom - 1) bad++;
      }
      return { total: rows.length, bad };
    })()`);
    expect(kv.total).toBeGreaterThan(0);
    expect(kv.bad).toBe(0);

    // Draft row shows a dot (8x8 px, text "Draft" preserved) when tree is narrow (11 rem), and clears "…" when wide.
    expect(await clickWhen(page!, `[...document.querySelectorAll('.atoms-bar-actions .explorer-action-btn')].find(b => b.textContent?.trim() === "Continue draft")`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-bar-actions .explorer-action-btn')?.textContent?.trim() === "Done"`)).toBe(true);
    let cmReady = false;
    for (let i = 0; i < 40 && !cmReady; i++) {
      // timer-wait: wait for CodeMirror to mount inside sandboxed editor iframe
      await Bun.sleep(100);
      cmReady = await evalInAppFrame<boolean>(page!, `Boolean(document.querySelector(".cm-content"))`).catch(() => false);
    }
    expect(cmReady).toBe(true);
    await page!.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    await evalInAppFrame(page!, `document.querySelector(".cm-content").focus();`);
    await typeInFrame(page!, expr => evalInAppFrame(page!, expr), "DOT_TEST", { expected: "DOT_TEST" });
    expect(await page!.until(`document.querySelector('.tree-row .tree-draft') !== null`)).toBe(true);
    const dotGeo = await page!.evaluate<{ w: number; h: number; text: string }>(`(() => {
      const d = document.querySelector('.tree-row .tree-draft');
      const r = d.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), text: d.textContent?.trim() ?? "" };
    })()`);
    expect(dotGeo).toEqual({ w: 8, h: 8, text: "Draft" });

    // Close About so maxPx has room for the whole draft row name, then double-click once from 11 rem (while Draft is a dot).
    expect(await clickWhen(page!, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    await nextFrames(page!, 2);
    const tp = await handlePoint(page!, '.split-handle[data-split-name="tree"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tp.x, y: tp.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tp.x, y: tp.y, button: "left", clickCount: 2 });
    expect(await page!.until(`(() => { const row = [...document.querySelectorAll('.tree-row')].find(r => r.textContent?.includes("Very Long Quarterly Planning Note.md")); const d = row?.querySelector('.tree-draft')?.getBoundingClientRect(); return Boolean(d && Math.round(d.width) > 20); })()`)).toBe(true);
    await nextFrames(page!, 2);
    const afterDotFit = await page!.evaluate<{ treeW: number; trunc: number; draftW: number; draftRight: number; dotsLeft: number }>(`(() => {
      const row = [...document.querySelectorAll('.tree-row')].find(r => r.textContent?.includes("Very Long Quarterly Planning Note.md"));
      const n = row.querySelector('.tree-name');
      const d = row.querySelector('.tree-draft').getBoundingClientRect();
      const b = row.querySelector('.row-dots-btn').getBoundingClientRect();
      return {
        treeW: Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width),
        trunc: n ? n.scrollWidth - n.clientWidth : 999,
        draftW: Math.round(d.width),
        draftRight: d.right,
        dotsLeft: b.left,
      };
    })()`);
    expect(afterDotFit.draftW).toBeGreaterThan(20);
    expect(afterDotFit.draftRight).toBeLessThanOrEqual(afterDotFit.dotsLeft + 1);
    expect(afterDotFit.trunc).toBeLessThanOrEqual(1);

    // Second double-click resets cleanly back to default (~260 px).
    const tpReset = await handlePoint(page!, '.split-handle[data-split-name="tree"]');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tpReset.x, y: tpReset.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tpReset.x, y: tpReset.y, button: "left", clickCount: 2 });
    await nextFrames(page!, 4);
    expect(Math.abs((await page!.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`)) - 260)).toBeLessThanOrEqual(2);

    // Widen tree to 22 rem: Draft expands to readable text and sits clear of "…".
    await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ tree: 22 }))`);
    await openExplorerOnNote(page!, origin);
    expect(await page!.until(`document.querySelector('.tree-row .tree-draft') !== null`)).toBe(true);
    const draftWide = await page!.evaluate<{ w: number; draftRight: number; dotsLeft: number }>(`(() => {
      const row = document.querySelector('.tree-row.selected');
      const d = row.querySelector('.tree-draft').getBoundingClientRect();
      const b = row.querySelector('.row-dots-btn').getBoundingClientRect();
      return { w: Math.round(d.width), draftRight: d.right, dotsLeft: b.left };
    })()`);
    expect(draftWide.w).toBeGreaterThan(20);
    expect(draftWide.draftRight).toBeLessThanOrEqual(draftWide.dotsLeft + 1);
  }, 60_000);

  test("UX23: print hides split handles and tree wrapper and prints Explorer content full width", async () => {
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

  test("UX23: delayed split-drag chunk sets split-dragging from press and releases cleanly; waiting pill stays centered over resized content", async () => {
    // Its own file goes to the Bin at the end: the note the other tests open stays.
    const goesId = (await atom!.kernel.create({ parent_id: rootDir, doc: { name: "Goes.md", type: "atom.file.markdown", text: "goes\n" } })).id;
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
      holdActionsChunk = true;
      await openExplorerOnNote(p2, proxyOrigin);

      const hp = await handlePoint(p2, '.split-handle[data-split-name="tree"]');
      await p2.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", buttons: 1, clickCount: 1 });
      await nextFrames(p2, 1);
      expect(await p2.evaluate<boolean>(`document.body.classList.contains("split-dragging")`)).toBe(true);
      await mouseMoveSteps(p2, hp.x, hp.x + 80, hp.y, 2);
      await p2.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp.x + 80, y: hp.y, button: "left", buttons: 0, clickCount: 1 });
      holdSplitChunk = false;
      releaseSplitChunk();
      // timer-wait: confirm released chunk promise does not begin a stuck drag
      await Bun.sleep(150);
      const afterPending = await p2.evaluate<{ bodyDrag: boolean; handleDrag: boolean }>(`({
        bodyDrag: document.body.classList.contains("split-dragging"),
        handleDrag: document.querySelector('.split-handle[data-split-name="tree"]').classList.contains("dragging"),
      })`);
      expect(afterPending).toEqual({ bodyDrag: false, handleDrag: false });

      const beforeDrag = await p2.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
      await dragHandle(p2, '.split-handle[data-split-name="tree"]', 60, { mode: "up" });
      const afterDrag = await p2.evaluate<number>(`Math.round(document.querySelector('.explorer-tree-pane').getBoundingClientRect().width)`);
      expect(afterDrag).toBeGreaterThan(beforeDrag + 30);

      await p2.evaluate(`(() => {
        const r = document.querySelector('[data-tree-id="${goesId}"]');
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

  test("UX23, MK8: corrupt localStorage never breaks; touch hides dividers and shows tree '…' on chosen row only", async () => {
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
      // Expand the root folder row if collapsed so at least two rows with "…" render in the tree.
      expect(await touchPage.until(`document.querySelector('.tree-row .row-dots-btn') !== null`)).toBe(true);
      await touchPage.evaluate(`(() => {
        const first = document.querySelector('.tree-row[aria-expanded="false"]');
        if (first) first.click();
      })()`);
      expect(await touchPage.until(`document.querySelectorAll('.tree-row .row-dots-btn').length >= 2`)).toBe(true);
      if (!(await touchPage.evaluate<boolean>(`document.querySelector('.tree-row.selected .row-dots-btn') !== null`))) {
        expect(await clickWhen(touchPage, `document.querySelector('.tree-row .row-dots-btn')?.closest('.tree-row')`)).toBe(true);
      }
      expect(await touchPage.until(`document.querySelector('.tree-row.selected .row-dots-btn') !== null && document.querySelector('.tree-row:not(.selected) .row-dots-btn') !== null`)).toBe(true);
      const touchState = await touchPage.evaluate<{ handleDisplay: string; selOpacity: string; selPe: string; otherOpacity: string; otherPe: string }>(`(() => {
        const h = document.querySelector('.split-handle[data-split-name="tree"]');
        const selBtn = document.querySelector('.tree-row.selected .row-dots-btn');
        const otherBtn = document.querySelector('.tree-row:not(.selected) .row-dots-btn');
        const selCs = getComputedStyle(selBtn);
        const otherCs = getComputedStyle(otherBtn);
        return {
          handleDisplay: getComputedStyle(h).display,
          selOpacity: selCs.opacity,
          selPe: selCs.pointerEvents,
          otherOpacity: otherCs.opacity,
          otherPe: otherCs.pointerEvents,
        };
      })()`);
      expect(touchState).toEqual({
        handleDisplay: "none",
        selOpacity: "1",
        selPe: "auto",
        otherOpacity: "0",
        otherPe: "none",
      });
    } finally {
      await touchPage.close();
    }
  }, 60_000);

  test("UX23: interrupting tree fit/reset or About reset with a third click restores the target width and matching ARIA", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    });
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer" })).status).toBe(200);
    await openExplorerOnNote(page!, origin);
    await page!.evaluate(`if (document.querySelector('.atoms-info-pane')) document.querySelector('button[aria-label="Info"]').click()`);
    expect(await page!.until(`document.querySelector('.atoms-info-pane') === null`)).toBe(true);
    await page!.evaluate(`(() => { for (const r of document.querySelectorAll('.tree-row[aria-expanded="true"]')) { if (r.textContent?.includes("ScrollList")) r.querySelector('.tree-toggle')?.click(); } })()`);
    await page!.evaluate(`(() => { const n = [...document.querySelectorAll('.tree-row')].find(r => r.textContent?.includes("Very Long Quarterly Planning Note.md")); if (!n) { for (const r of document.querySelectorAll('.tree-row[aria-expanded="false"]')) r.click(); } })()`);
    await nextFrames(page!, 2);

    const readPane = (paneSel: string, handleSel: string, key: string) =>
      page!.evaluate<{ shown: number; inlineW: string; ariaNow: number; stored: number | null }>(`(() => {
        const pane = document.querySelector(${JSON.stringify(paneSel)});
        const h = document.querySelector(${JSON.stringify(handleSel)});
        const target = pane?.parentElement?.classList?.contains("split-pane") ? pane.parentElement : pane;
        const panes = JSON.parse(localStorage.getItem("atom.panes") || "{}");
        return {
          shown: Math.round(pane.getBoundingClientRect().width),
          inlineW: target.style.getPropertyValue("--split-w"),
          ariaNow: Number(h.getAttribute("aria-valuenow")),
          stored: typeof panes[${JSON.stringify(key)}] === "number" ? Math.round(panes[${JSON.stringify(key)}] * 16) : null,
        };
      })()`);

    const restoreTreeAnim = await widenPaneAnimations(page!, 6);
    try {
      // 1. Tree fit interrupted by a third click restores the fit target.
      const treePaneSel = ".split-pane:has(> .explorer-tree-pane)";
      const treeFitStartW = await page!.evaluate<number>(`document.querySelector(${JSON.stringify(treePaneSel)}).getBoundingClientRect().width`);
      const tFit = await handlePoint(page!, '.split-handle[data-split-name="tree"]');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tFit.x, y: tFit.y, button: "left", buttons: 1, clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tFit.x, y: tFit.y, button: "left", buttons: 0, clickCount: 2 });
      expect(
        await page!.until(`(() => { const p = document.querySelector(${JSON.stringify(treePaneSel)}); return !!p && p.classList.contains("split-animating") && Math.abs(p.getBoundingClientRect().width - ${JSON.stringify(treeFitStartW)}) > 4; })()`),
        "tree fit animation active",
      ).toBe(true);
      const t3Fit = await pressAnimatedHandle(page!, '.split-handle[data-split-name="tree"]', treePaneSel);
      expect(t3Fit.wasAnimating, "tree fit animating before third click").toBe(true);
      expect(t3Fit.dragging, "third click landed during tree fit").toBe(true);
      expect(Math.abs(t3Fit.frozenPx - t3Fit.targetPx), `tree fit frozen ${t3Fit.frozenPx.toFixed(1)} vs target ${t3Fit.targetPx}`).toBeGreaterThan(4);
      await releaseAnimatedHandle(page!, '.split-handle[data-split-name="tree"]', t3Fit.x, t3Fit.y);
      expect(await page!.until(`(() => { const p = document.querySelector(${JSON.stringify(treePaneSel)}); return !!p && !p.classList.contains("split-animating") && Math.abs(p.getBoundingClientRect().width - ${JSON.stringify(t3Fit.targetPx)}) <= 2 && localStorage.getItem("atom.panes") !== null; })()`)).toBe(true);
      const treeAfterFit = await readPane('.explorer-tree-pane', '.split-handle[data-split-name="tree"]', "tree");
      expect(treeAfterFit.stored, "tree fit stored target").not.toBeNull();
      expect(Math.abs(treeAfterFit.shown - treeAfterFit.stored!), `tree fit shown ${treeAfterFit.shown} vs kept ${treeAfterFit.stored}`).toBeLessThanOrEqual(2);
      expect(Math.abs(treeAfterFit.ariaNow - treeAfterFit.shown), `tree fit aria ${treeAfterFit.ariaNow} vs shown ${treeAfterFit.shown}`).toBeLessThanOrEqual(2);

      // 2. Tree reset interrupted by a third click restores default 260 px.
      const treeResetStartW = await page!.evaluate<number>(`document.querySelector(${JSON.stringify(treePaneSel)}).getBoundingClientRect().width`);
      const tReset = await handlePoint(page!, '.split-handle[data-split-name="tree"]');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tReset.x, y: tReset.y, button: "left", buttons: 1, clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tReset.x, y: tReset.y, button: "left", buttons: 0, clickCount: 2 });
      expect(
        await page!.until(`(() => { const p = document.querySelector(${JSON.stringify(treePaneSel)}); return !!p && p.classList.contains("split-animating") && Math.abs(p.getBoundingClientRect().width - ${JSON.stringify(treeResetStartW)}) > 4; })()`),
        "tree reset animation active",
      ).toBe(true);
      const t3Reset = await pressAnimatedHandle(page!, '.split-handle[data-split-name="tree"]', treePaneSel);
      expect(t3Reset.wasAnimating, "tree reset animating before third click").toBe(true);
      expect(t3Reset.dragging, "third click landed during tree reset").toBe(true);
      expect(Math.abs(t3Reset.frozenPx - t3Reset.targetPx), `tree reset frozen ${t3Reset.frozenPx.toFixed(1)} vs target ${t3Reset.targetPx}`).toBeGreaterThan(4);
      await releaseAnimatedHandle(page!, '.split-handle[data-split-name="tree"]', t3Reset.x, t3Reset.y);
      expect(await page!.until(`(() => { const p = document.querySelector(${JSON.stringify(treePaneSel)}); const panes = JSON.parse(localStorage.getItem("atom.panes") || "{}"); return !!p && !p.classList.contains("split-animating") && Math.abs(p.getBoundingClientRect().width - 260) <= 2 && p.style.getPropertyValue("--split-w") === "" && typeof panes["tree"] !== "number"; })()`)).toBe(true);
      const treeAfterReset = await readPane('.explorer-tree-pane', '.split-handle[data-split-name="tree"]', "tree");
      expect(Math.abs(treeAfterReset.shown - 260), `tree reset shown ${treeAfterReset.shown}`).toBeLessThanOrEqual(2);
      expect(treeAfterReset.inlineW).toBe("");
      expect(treeAfterReset.stored).toBeNull();
      expect(Math.abs(treeAfterReset.ariaNow - 260), `tree reset aria ${treeAfterReset.ariaNow}`).toBeLessThanOrEqual(2);
    } finally {
      await restoreTreeAnim();
    }

    // 3. About reset interrupted by a third click restores default 300 px.
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ info: 22 }));`);
    await openExplorerOnNote(page!, origin);
    await page!.evaluate(`if (!document.querySelector('.atoms-info-pane')) document.querySelector('button[aria-label="Info"]').click()`);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="info"]') !== null && Math.abs(Math.round(document.querySelector('.atoms-info-pane').getBoundingClientRect().width) - 352) <= 2`)).toBe(true);
    const restoreAboutAnim = await widenPaneAnimations(page!, 6);
    try {
      const infoPaneSel = ".split-pane:has(> .atoms-info-pane)";
      const infoResetStartW = await page!.evaluate<number>(`document.querySelector(${JSON.stringify(infoPaneSel)}).getBoundingClientRect().width`);
      const iReset = await handlePoint(page!, '.split-handle[data-split-name="info"]');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: iReset.x, y: iReset.y, button: "left", buttons: 1, clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: iReset.x, y: iReset.y, button: "left", buttons: 0, clickCount: 2 });
      expect(
        await page!.until(`(() => { const p = document.querySelector(${JSON.stringify(infoPaneSel)}); return !!p && p.classList.contains("split-animating") && Math.abs(p.getBoundingClientRect().width - ${JSON.stringify(infoResetStartW)}) > 4; })()`),
        "About reset animation active",
      ).toBe(true);
      const i3Reset = await pressAnimatedHandle(page!, '.split-handle[data-split-name="info"]', infoPaneSel);
      expect(i3Reset.wasAnimating, "About reset animating before third click").toBe(true);
      expect(i3Reset.dragging, "third click landed during About reset").toBe(true);
      expect(Math.abs(i3Reset.frozenPx - i3Reset.targetPx), `About reset frozen ${i3Reset.frozenPx.toFixed(1)} vs target ${i3Reset.targetPx}`).toBeGreaterThan(4);
      await releaseAnimatedHandle(page!, '.split-handle[data-split-name="info"]', i3Reset.x, i3Reset.y);
      expect(await page!.until(`(() => { const p = document.querySelector(${JSON.stringify(infoPaneSel)}); const panes = JSON.parse(localStorage.getItem("atom.panes") || "{}"); return !!p && !p.classList.contains("split-animating") && Math.abs(p.getBoundingClientRect().width - 300) <= 2 && p.style.getPropertyValue("--split-w") === "" && typeof panes["info"] !== "number"; })()`)).toBe(true);
      const infoAfterReset = await readPane('.atoms-info-pane', '.split-handle[data-split-name="info"]', "info");
      expect(Math.abs(infoAfterReset.shown - 300), `info reset shown ${infoAfterReset.shown}`).toBeLessThanOrEqual(2);
      expect(infoAfterReset.inlineW).toBe("");
      expect(infoAfterReset.stored).toBeNull();
      expect(Math.abs(infoAfterReset.ariaNow - 300), `info reset aria ${infoAfterReset.ariaNow}`).toBeLessThanOrEqual(2);
    } finally {
      await restoreAboutAnim();
    }
  }, 60_000);
});

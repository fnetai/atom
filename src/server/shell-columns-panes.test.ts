// UX1, UX4, UX7, UX20, UX23: end-to-end Chrome tests for resizable Columns view (per-column widths
// and trailing Inspector via Split / SplitHandle). Every drag uses real mouse input and verifies
// mid-drag movement before release; animated fit asserts intermediate width movement; pseudo-element
// checks assert the element is rendered (not `display: none`).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import {
  chromeOf,
  nextFrames,
  openChrome,
  requireChromeInCi,
  resize,
  shellReady,
  showPasswordSignIn,
  type Page,
} from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX23: CI has no Chrome to check resizable columns with");

const lines: string[] = [];
const log = { info: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's columns test password" };

let atom: Started | undefined;
let page: Page | undefined;
let origin = "";
let adminCookie = "";
let adminGuard = "";
let rootDir!: Id;
let folderA!: Id;
let folderB!: Id;
let longNote!: Id;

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

async function setDesktop(p: Page, width: number, height: number, reducedMotion: "reduce" | "no-preference" = "reduce"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: reducedMotion },
    ],
  });
  await resize(p, { width, height, mobile: false }, shellReady(height));
}

async function dispatchKey(p: Page, key: string, code: string, keyCode: number): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
}

async function handlePoint(p: Page, selector: string): Promise<{ x: number; y: number }> {
  return await p.evaluate<{ x: number; y: number }>(`(() => {
    const h = document.querySelector(${JSON.stringify(selector)});
    if (!h) throw new Error("Missing handle " + ${JSON.stringify(selector)});
    const r = h.getBoundingClientRect();
    const x = h.classList.contains("last") ? r.left - 3 : r.left + r.width / 2;
    return { x, y: r.top + Math.min(80, Math.max(24, r.height / 2)) };
  })()`);
}

async function mouseMoveSteps(p: Page, fromX: number, toX: number, y: number, steps = 5): Promise<void> {
  for (let i = 1; i <= steps; i++) {
    const x = fromX + ((toX - fromX) * i) / steps;
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  }
}

async function dragHandle(
  p: Page,
  selector: string,
  deltaX: number,
  opts: {
    mode?: "up" | "escape" | "blur";
    midCheck?: () => Promise<void>;
    steps?: number;
  } = {},
): Promise<void> {
  const mode = opts.mode ?? "up";
  const { x: startX, y } = await handlePoint(p, selector);
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: startX, y, button: "left", buttons: 1, clickCount: 1 });
  await nextFrames(p, 2);
  if (Math.abs(deltaX) > 0) {
    await mouseMoveSteps(p, startX, startX + deltaX, y, opts.steps ?? 5);
    await nextFrames(p, 2);
  }
  if (opts.midCheck) await opts.midCheck();
  const endX = startX + deltaX;
  if (mode === "up") {
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  } else if (mode === "blur") {
    await p.evaluate(`window.dispatchEvent(new Event("blur"))`);
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  } else {
    await dispatchKey(p, "Escape", "Escape", 27);
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  }
  await nextFrames(p, 2);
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
  folderA = (await k.create({ parent_id: rootDir, doc: { name: "Projects", type: "atom.folder" } })).id;
  folderB = (await k.create({ parent_id: folderA, doc: { name: "Garden", type: "atom.folder" } })).id;
  longNote = (
    await k.create({
      parent_id: folderB,
      doc: { name: "Very Long Annual Planning Checklist For The Garden.md", type: "atom.file.markdown", text: "# Plan\n\nBody." },
    })
  ).id;

  expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns" })).status).toBe(200);
  page = await openChrome(chrome, { finePointer: true });
  await signInPage(page, origin);
  await setDesktop(page, 1280, 800);
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe("resizable Columns view (UX1, UX4, UX7, UX20, UX23)", () => {
  if (chrome === null) return;

  test("UX23: dragging column-0 and column-1 updates width mid-drag, persists with zero first-paint jump, updates aria-valuemax with Inspector, and adds no overflow when all fit", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await page!.go(`${origin}/atoms/${folderA}`);
    expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 2`)).toBe(true);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="column-0"]') !== null`)).toBe(true);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="column-1"]') !== null`)).toBe(true);

    // Zero phantom horizontal scroll from the last column handle's hit zone when all columns fit.
    const fitOverflow = await page!.evaluate<{ sw: number; cw: number; lastRight: number; stripRight: number }>(`(() => {
      const c = document.querySelector('.columns');
      const last = c.querySelector('.column.last');
      return { sw: c.scrollWidth, cw: c.clientWidth, lastRight: last.getBoundingClientRect().right, stripRight: c.getBoundingClientRect().right };
    })()`);
    expect(fitOverflow.sw).toBe(fitOverflow.cw);
    expect(Math.abs(fitOverflow.lastRight - fitOverflow.stripRight)).toBeLessThanOrEqual(1);

    // Toggling Inspector updates column divider aria-valuemax while keeping .columns mounted.
    const maxWithInspector = await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="column-0"]').getAttribute("aria-valuemax"))`);
    await page!.evaluate(`window.__origCols = document.querySelector('.columns');`);
    await page!.evaluate(`document.querySelector('button[aria-label="About"]').click()`);
    expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
    await nextFrames(page!, 2);
    const maxWithoutInspector = await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="column-0"]').getAttribute("aria-valuemax"))`);
    expect(maxWithoutInspector).toBeGreaterThan(maxWithInspector + 200);
    expect(await page!.evaluate<boolean>(`document.querySelector('.columns') === window.__origCols`)).toBe(true);
    await page!.evaluate(`document.querySelector('button[aria-label="About"]').click()`);
    expect(await page!.until(`document.querySelector('#atoms-columns-inspector') !== null`)).toBe(true);
    await nextFrames(page!, 2);

    // Drag column-0 wider, verifying width moved mid-drag.
    const col0Start = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-0').getBoundingClientRect().width)`);
    let col0Mid = 0;
    await dragHandle(page!, '.split-handle[data-split-name="column-0"]', 80, {
      midCheck: async () => {
        col0Mid = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-0').getBoundingClientRect().width)`);
      },
    });
    expect(col0Mid).toBeGreaterThanOrEqual(col0Start + 40);
    const col0After = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-0').getBoundingClientRect().width)`);
    expect(col0After).toBeGreaterThanOrEqual(col0Start + 60);

    // Drag column-1 wider, verifying mid-drag movement and Inspector still reserving at least its width.
    const col1Start = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-1').getBoundingClientRect().width)`);
    let col1Mid = 0;
    await dragHandle(page!, '.split-handle[data-split-name="column-1"]', 70, {
      midCheck: async () => {
        col1Mid = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-1').getBoundingClientRect().width)`);
      },
    });
    expect(col1Mid).toBeGreaterThanOrEqual(col1Start + 35);
    const col1After = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-1').getBoundingClientRect().width)`);
    expect(col1After).toBeGreaterThanOrEqual(col1Start + 50);
    const infoW = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-columns-inspector').getBoundingClientRect().width)`);
    expect(infoW).toBeGreaterThanOrEqual(351);

    // Reload and confirm zero first-paint jump and matching initial aria-valuenow.
    const probe = await page!.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__firstCol0Widths = [];
        const obs = new MutationObserver(() => {
          const el = document.querySelector('#atoms-col-0');
          if (el) {
            const w = Math.round(el.getBoundingClientRect().width);
            if (w > 0) window.__firstCol0Widths.push(w);
          }
        });
        obs.observe(document, { childList: true, subtree: true });`,
    });
    try {
      await page!.reload();
      expect(await page!.until(`document.querySelector('#atoms-col-0') !== null && document.querySelector('.split-handle[data-split-name="column-0"]') !== null`)).toBe(true);
      await nextFrames(page!, 3);
      const reloadInfo = await page!.evaluate<{ widths: number[]; finalW: number; ariaNow: number; col1W: number }>(`({
        widths: window.__firstCol0Widths.slice(0, 5),
        finalW: Math.round(document.querySelector('#atoms-col-0').getBoundingClientRect().width),
        ariaNow: Number(document.querySelector('.split-handle[data-split-name="column-0"]').getAttribute("aria-valuenow")),
        col1W: Math.round(document.querySelector('#atoms-col-1').getBoundingClientRect().width),
      })`);
      expect(Math.abs(reloadInfo.finalW - col0After)).toBeLessThanOrEqual(2);
      expect(Math.abs(reloadInfo.ariaNow - reloadInfo.finalW)).toBeLessThanOrEqual(1);
      expect(Math.abs(reloadInfo.col1W - col1After)).toBeLessThanOrEqual(2);
      if (reloadInfo.widths.length > 0) {
        expect(Math.abs(reloadInfo.widths[0]! - reloadInfo.finalW)).toBeLessThanOrEqual(2);
      }
    } finally {
      await page!.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: probe.identifier }).catch(() => {});
    }
  }, 60_000);

  test("UX23: Escape and blur cancel column drags after moving mid-drag and leave storage empty; pseudo-elements are actually rendered", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await page!.go(`${origin}/atoms/${folderA}`);
    expect(await page!.until(`document.querySelector('.split-handle[data-split-name="column-0"]') !== null`)).toBe(true);

    // Verify separator pseudo-elements are genuinely rendered (not display: none or content: none).
    const pseudo = await page!.evaluate<{ beforeDisplay: string; beforeContent: string; afterDisplay: string; afterContent: string }>(`(() => {
      const h = document.querySelector('.split-handle[data-split-name="column-0"]');
      const b = getComputedStyle(h, "::before");
      const a = getComputedStyle(h, "::after");
      return { beforeDisplay: b.display, beforeContent: b.content, afterDisplay: a.display, afterContent: a.content };
    })()`);
    expect(pseudo.beforeDisplay).not.toBe("none");
    expect(pseudo.beforeContent).not.toBe("none");
    expect(pseudo.afterDisplay).not.toBe("none");
    expect(pseudo.afterContent).not.toBe("none");

    const baseW = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-0').getBoundingClientRect().width)`);
    for (const mode of ["escape", "blur"] as const) {
      let midW = 0;
      await dragHandle(page!, '.split-handle[data-split-name="column-0"]', 80, {
        mode,
        midCheck: async () => {
          midW = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-0').getBoundingClientRect().width)`);
        },
      });
      expect(midW, mode).toBeGreaterThanOrEqual(baseW + 40);
      const afterW = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-0').getBoundingClientRect().width)`);
      expect(Math.abs(afterW - baseW), mode).toBeLessThanOrEqual(2);
      expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`), mode).toBeNull();
    }
  }, 45_000);

  test("UX23: animated double-click auto-fit on a column actually moves through intermediate widths and fits the long name", async () => {
    await setDesktop(page!, 1280, 800, "no-preference");
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await page!.go(`${origin}/atoms/${folderB}`);
    expect(await page!.until(`document.querySelector('.column.last .col-row-name') !== null`)).toBe(true);
    expect(await page!.until(`document.querySelector('.split-handle.last') !== null`)).toBe(true);

    const startW = await page!.evaluate<number>(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width)`);
    const hp = await handlePoint(page!, '.split-handle.last');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp.x, y: hp.y, button: "left", clickCount: 2 });

    // Sample rendered widths across ~260ms animation and assert strictly intermediate movement.
    const samples = await page!.evaluate<number[]>(`new Promise(resolve => {
      const col = document.querySelector('.column.last');
      const seen = [];
      let count = 0;
      const step = () => {
        seen.push(col.getBoundingClientRect().width);
        if (++count >= 18) return resolve(seen);
        requestAnimationFrame(() => setTimeout(step, 8));
      };
      requestAnimationFrame(step);
    })`);
    const finalInfo = await page!.evaluate<{ w: number; trunc: number }>(`(() => {
      const col = document.querySelector('.column.last');
      const name = [...col.querySelectorAll('.col-row-name')].find(el => el.textContent?.includes("Very Long Annual Planning Checklist"));
      return { w: Math.round(col.getBoundingClientRect().width), trunc: name ? name.scrollWidth - name.clientWidth : 999 };
    })()`);
    expect(finalInfo.w).toBeGreaterThan(startW + 80);
    expect(finalInfo.trunc).toBeLessThanOrEqual(1);
    const intermediate = samples.filter(w => w > startW + 2 && w < finalInfo.w - 2);
    expect(intermediate.length, `expected intermediate animated width between ${startW} and ${finalInfo.w}, got ${samples.map(w => Math.round(w)).join(",")}`).toBeGreaterThan(0);

    // Wait for the animation to finish, scroll the fitted column's right edge into view, then double-click again to reset (~224 px).
    expect(await page!.until(`!document.querySelector('.column.last.split-animating')`)).toBe(true);
    await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
    await nextFrames(page!, 2);
    const hp2 = await handlePoint(page!, '.split-handle.last');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
    expect(await page!.until(`Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 224) <= 2`)).toBe(true);
  }, 45_000);

  test("UX4, UX23: arrow navigation skips handles, roving tabIndex keeps one divider in Tab order, Inspector toggle preserves columns, and print shows only last column + Inspector", async () => {
    await setDesktop(page!, 1280, 800);
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await page!.go(`${origin}/atoms/${folderB}`);
    expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 3 && document.querySelector('#atoms-col-0 .col-row') !== null`)).toBe(true);

    // Roving tabIndex: exactly one column divider has tabindex="0".
    const tabZeros = await page!.evaluate<number>(`document.querySelectorAll('.columns > .split-handle[tabindex="0"]').length`);
    expect(tabZeros).toBe(1);

    // ArrowRight / ArrowLeft across columns skips .split-handle siblings.
    await page!.evaluate(`document.querySelector('#atoms-col-0 .col-row').focus()`);
    await dispatchKey(page!, "ArrowRight", "ArrowRight", 39);
    await nextFrames(page!, 2);
    expect(await page!.evaluate<string | null>(`document.activeElement?.closest('.column')?.id ?? null`)).toBe("atoms-col-1");
    await dispatchKey(page!, "ArrowLeft", "ArrowLeft", 37);
    await nextFrames(page!, 2);
    expect(await page!.evaluate<string | null>(`document.activeElement?.closest('.column')?.id ?? null`)).toBe("atoms-col-0");

    // Closing and reopening Inspector keeps the exact same .columns node mounted.
    await page!.evaluate(`window.__origCols = document.querySelector('.columns');`);
    await page!.evaluate(`document.querySelector('button[aria-label="About"]').click()`);
    expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('.columns') === window.__origCols`)).toBe(true);
    await page!.evaluate(`document.querySelector('button[aria-label="About"]').click()`);
    expect(await page!.until(`document.querySelector('#atoms-columns-inspector') !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('.columns') === window.__origCols`)).toBe(true);

    // Print keeps only the last column and Inspector visible and hides split handles.
    await page!.send("Emulation.setEmulatedMedia", { media: "print" });
    try {
      const printState = await page!.evaluate<{ col0: string; colLast: string; inspector: string; handlesVisible: number }>(`(() => {
        const cols = [...document.querySelectorAll('.columns > .column')];
        return {
          col0: getComputedStyle(cols[0]).display,
          colLast: getComputedStyle(cols.at(-1)).display,
          inspector: getComputedStyle(document.querySelector('#atoms-columns-inspector')).display,
          handlesVisible: [...document.querySelectorAll('.split-handle')].filter(h => getComputedStyle(h).display !== 'none').length,
        };
      })()`);
      expect(printState).toEqual({ col0: "none", colLast: "block", inspector: "block", handlesVisible: 0 });
    } finally {
      await page!.send("Emulation.setEmulatedMedia", { media: "screen" });
    }
  }, 45_000);
});

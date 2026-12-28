// UX1, UX4, UX7, UX20, UX23: end-to-end Chrome tests for resizable Columns view (per-column widths
// and trailing About panel via Split / SplitHandle). Every drag uses real mouse input and verifies
// mid-drag movement before release; animated fit asserts intermediate width movement; pseudo-element
// checks assert the element is rendered (not `display: none`).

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

  test("UX23: dragging column-0 and column-1 updates width mid-drag, persists with zero first-paint jump, updates aria-valuemax with About, and adds no overflow when all fit", async () => {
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

    // Toggling About updates column divider aria-valuemax while keeping .columns mounted.
    const maxWithInspector = await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="column-0"]').getAttribute("aria-valuemax"))`);
    await page!.evaluate(`window.__origCols = document.querySelector('.columns');`);
    await page!.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
    expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
    await nextFrames(page!, 2);
    const maxWithoutInspector = await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="column-0"]').getAttribute("aria-valuemax"))`);
    expect(maxWithoutInspector).toBeGreaterThan(maxWithInspector + 200);
    expect(await page!.evaluate<boolean>(`document.querySelector('.columns') === window.__origCols`)).toBe(true);
    await page!.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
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

    // Drag column-1 wider, verifying mid-drag movement and About still reserving at least its width.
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

    const quickBack = await widenPaneAnimations(page!, 6);
    const startW = await page!.evaluate<number>(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width)`);
    const hp = await handlePoint(page!, '.split-handle.last');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp.x, y: hp.y, button: "left", clickCount: 2 });

    // Sample rendered widths across the animation, made six times longer, and assert strictly intermediate movement.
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
    expect(await page!.until(`!document.querySelector('.column.last.split-animating')`)).toBe(true);
    await quickBack();
    const finalInfo = await page!.evaluate<{ w: number; trunc: number }>(`(() => {
      const col = document.querySelector('.column.last');
      const name = [...col.querySelectorAll('.col-row-name')].find(el => el.textContent?.includes("Very Long Annual Planning Checklist"));
      return { w: Math.round(col.getBoundingClientRect().width), trunc: name ? name.scrollWidth - name.clientWidth : 999 };
    })()`);
    expect(finalInfo.w).toBeGreaterThan(startW + 80);
    expect(finalInfo.trunc).toBeLessThanOrEqual(1);
    const intermediate = samples.filter(w => w > startW + 2 && w < finalInfo.w - 2);
    expect(intermediate.length, `expected intermediate animated width between ${startW} and ${finalInfo.w}, got ${samples.map(w => Math.round(w)).join(",")}`).toBeGreaterThan(0);

    // The fitted column's divider stays in view without manual scroll.
    await nextFrames(page!, 2);
    const inViewBeforeReset = await page!.evaluate<{ hRight: number; stripRight: number }>(`(() => {
      const h = document.querySelector('.split-handle.last').getBoundingClientRect();
      const s = document.querySelector('.columns').getBoundingClientRect();
      return { hRight: h.right, stripRight: s.right };
    })()`);
    expect(inViewBeforeReset.hRight).toBeLessThanOrEqual(inViewBeforeReset.stripRight + 2);
    const hp2 = await handlePoint(page!, '.split-handle.last');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
    expect(await page!.until(`Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 224) <= 2`)).toBe(true);
  }, 45_000);

  test("UX23: a fit whose end comes before its movement is over still ends at its full width, with the divider in view", async () => {
    await setDesktop(page!, 1280, 800, "no-preference");
    await page!.evaluate(`localStorage.removeItem("atom.panes")`);
    await page!.go(`${origin}/atoms/${folderB}`);
    expect(await page!.until(`document.querySelector('.column.last .col-row-name') !== null && document.querySelector('.split-handle.last') !== null`)).toBe(true);
    // A slow machine starts the movement late, so the fit's own end timer comes while the column still
    // grows. Here the movement takes 2 s instead, and what stands when that timer comes is written down.
    await page!.evaluate(`(() => {
      document.documentElement.style.setProperty("--quick", "2s");
      const original = window.setTimeout.bind(window);
      window.setTimeout = (handler, timeout, ...args) => timeout !== 260 ? original(handler, timeout, ...args) : original(() => {
        const col = document.querySelector('.column.last');
        window.__cut = {
          moving: col.getAnimations().some(a => a.playState === "running" && (a.transitionProperty === "flex-basis" || a.transitionProperty === "width")),
          before: col.getBoundingClientRect().width,
        };
        handler();
        window.__cut.after = col.getBoundingClientRect().width;
        document.documentElement.style.removeProperty("--quick");
      }, timeout);
    })()`);
    const hp = await handlePoint(page!, '.split-handle.last');
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", clickCount: 2 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp.x, y: hp.y, button: "left", clickCount: 2 });
    expect(await page!.until(`window.__cut?.after !== undefined`)).toBe(true);
    const cut = await page!.evaluate<{ moving: boolean; before: number; after: number }>(`window.__cut`);
    expect(cut.moving).toBe(true);
    expect(await page!.until(`document.querySelector('.column.last').getAnimations().length === 0 && !document.querySelector('.columns.held, .columns.settling')`)).toBe(true);
    const ended = await page!.evaluate<{ w: number; hRight: number; stripRight: number }>(`({
      w: document.querySelector('.column.last').getBoundingClientRect().width,
      hRight: document.querySelector('.split-handle.last').getBoundingClientRect().right,
      stripRight: document.querySelector('.columns').getBoundingClientRect().right,
    })`);
    // Without room between the two widths the test would have measured nothing.
    expect(ended.w).toBeGreaterThan(cut.before + 2);
    expect(ended.hRight).toBeLessThanOrEqual(ended.stripRight + 2);
    expect(Math.abs(ended.w - cut.after)).toBeLessThanOrEqual(1);
  }, 45_000);

  test("UX23: About closed uses full width; held divider stays under pointer on deep path at 1000/1280 without re-snap; Escape/blur restore scroll and About; settling ends cleanly; divider stays in view after End", async () => {
    const k = atom!.kernel;
    const chain: Id[] = [];
    let parent = folderB;
    for (let i = 1; i <= 5; i++) {
      const f = await k.create({ parent_id: parent, doc: { name: `Level${i}`, type: "atom.folder" } });
      chain.push(f.id);
      parent = f.id;
    }
    const deepest = chain.at(-1)!;
    try {
      // About closed: any kept column width still fills the entire strip width (no 352 px gap).
      await setDesktop(page!, 1280, 800);
      await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ "column-0": 18 }))`);
      await page!.go(`${origin}/atoms/${folderA}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 2`)).toBe(true);
      await page!.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
      expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
      await nextFrames(page!, 2);
      const closedFit = await page!.evaluate<{ stripRight: number; mainRight: number }>(`({
        stripRight: Math.round(document.querySelector('.columns').getBoundingClientRect().right),
        mainRight: Math.round(document.querySelector('.main').getBoundingClientRect().right),
      })`);
      expect(Math.abs(closedFit.stripRight - closedFit.mainRight)).toBeLessThanOrEqual(1);

      // Reload with kept width in storage, close About again, and confirm it still fills full width.
      await page!.reload();
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 2`)).toBe(true);
      await page!.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
      expect(await page!.until(`document.querySelector('.columns.full') !== null && document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
      await nextFrames(page!, 2);
      const closedReload = await page!.evaluate<{ stripRight: number; mainRight: number }>(`({
        stripRight: Math.round(document.querySelector('.columns').getBoundingClientRect().right),
        mainRight: Math.round(document.querySelector('.main').getBoundingClientRect().right),
      })`);
      expect(Math.abs(closedReload.stripRight - closedReload.mainRight)).toBeLessThanOrEqual(1);

      // About closed: second-last column made wider at strip end must not re-snap after release.
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await page!.go(`${origin}/atoms/${deepest}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
      await page!.evaluate(`if (document.querySelector('#atoms-columns-inspector')) document.querySelector('button[aria-label="Info"]').click()`);
      expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
      await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
      await nextFrames(page!, 2);
      const secondLastClosedSel = await page!.evaluate<string>(`(() => {
        const hs = [...document.querySelectorAll('.columns > .split-handle')];
        const name = hs.at(-2)?.getAttribute("data-split-name");
        return name ? '.split-handle[data-split-name="' + name + '"]' : '.columns > .split-handle:nth-last-of-type(2)';
      })()`);
      let closedMidScroll = 0;
      await dragHandle(page!, secondLastClosedSel, 60, {
        midCheck: async () => {
          closedMidScroll = await page!.evaluate<number>(`document.querySelector('.columns').scrollLeft`);
        },
      });
      await nextFrames(page!, 4);
      const closedAfterScroll = await page!.evaluate<number>(`document.querySelector('.columns').scrollLeft`);
      expect(Math.abs(closedAfterScroll - closedMidScroll), "About closed second-last release no re-snap").toBeLessThanOrEqual(2);

      // About closed: last column narrowed while held tracks the pointer with scrollLeft unchanged.
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await page!.go(`${origin}/atoms/${deepest}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
      await page!.evaluate(`if (document.querySelector('#atoms-columns-inspector')) document.querySelector('button[aria-label="Info"]').click()`);
      expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
      await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
      await nextFrames(page!, 2);
      const closedLastBefore = await page!.evaluate<{ hX: number; scrollL: number }>(`(() => {
        const h = document.querySelector('.split-handle.last').getBoundingClientRect();
        const c = document.querySelector('.columns');
        return { hX: h.left, scrollL: c.scrollLeft };
      })()`);
      let closedLastMid = { hX: 0, scrollL: 0 };
      await dragHandle(page!, '.split-handle.last', -40, {
        midCheck: async () => {
          closedLastMid = await page!.evaluate(`(() => {
            const h = document.querySelector('.split-handle.last').getBoundingClientRect();
            const c = document.querySelector('.columns');
            return { hX: h.left, scrollL: c.scrollLeft };
          })()`);
        },
      });
      expect(Math.abs((closedLastMid.hX - closedLastBefore.hX) - (-40)), "About closed last narrow edge delta").toBeLessThanOrEqual(2);
      expect(Math.abs(closedLastMid.scrollL - closedLastBefore.scrollL), "About closed last narrow scrollLeft").toBeLessThanOrEqual(1);

      // Reopen About for hold checks.
      await page!.evaluate(`if (!document.querySelector('#atoms-columns-inspector')) document.querySelector('button[aria-label="Info"]').click()`);
      expect(await page!.until(`document.querySelector('#atoms-columns-inspector') !== null`)).toBe(true);

      // Deep path (7 folders total) at 1000 px and 1280 px, strip at end — held divider tracks pointer without jumping About or scrolling.
      for (const vpWidth of [1000, 1280] as const) {
        await page!.evaluate(`localStorage.removeItem("atom.panes")`);
        await setDesktop(page!, vpWidth, 800);
        await page!.go(`${origin}/atoms/${deepest}`);
        expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
        await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
        await nextFrames(page!, 2);

        const before = await page!.evaluate<{ hX: number; infoL: number; scrollL: number }>(`(() => {
          const h = document.querySelector('.split-handle.last').getBoundingClientRect();
          const info = document.querySelector('#atoms-columns-inspector').getBoundingClientRect();
          const c = document.querySelector('.columns');
          return { hX: h.left, infoL: info.left, scrollL: c.scrollLeft };
        })()`);

        // Narrow last column by 40 px: divider must move -40 px under the pointer (not stay pinned).
        let midNarrow = { hX: 0, infoL: 0, scrollL: 0 };
        await dragHandle(page!, '.split-handle.last', -40, {
          midCheck: async () => {
            midNarrow = await page!.evaluate(`(() => {
              const h = document.querySelector('.split-handle.last').getBoundingClientRect();
              const info = document.querySelector('#atoms-columns-inspector').getBoundingClientRect();
              const c = document.querySelector('.columns');
              return { hX: h.left, infoL: info.left, scrollL: c.scrollLeft };
            })()`);
          },
        });
        expect(Math.abs((midNarrow.hX - before.hX) - (-40)), `vp=${vpWidth} narrow edge delta`).toBeLessThanOrEqual(2);
        expect(Math.abs((midNarrow.infoL - before.infoL) - (-40)), `vp=${vpWidth} narrow About delta`).toBeLessThanOrEqual(2);
        expect(Math.abs(midNarrow.scrollL - before.scrollL), `vp=${vpWidth} narrow scrollLeft`).toBeLessThanOrEqual(1);

        // Wider (+60 px) on last column at strip end: divider stays inside .columns (never hidden under About).
        await page!.evaluate(`localStorage.removeItem("atom.panes")`);
        await page!.go(`${origin}/atoms/${deepest}`);
        expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
        await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
        await nextFrames(page!, 2);
        let midWide = { hRight: 0, stripRight: 0 };
        await dragHandle(page!, '.split-handle.last', 60, {
          midCheck: async () => {
            midWide = await page!.evaluate(`(() => {
              const h = document.querySelector('.split-handle.last').getBoundingClientRect();
              const s = document.querySelector('.columns').getBoundingClientRect();
              return { hRight: h.right, stripRight: s.right };
            })()`);
          },
        });
        expect(midWide.hRight, `vp=${vpWidth} wider divider stays visible`).toBeLessThanOrEqual(midWide.stripRight + 2);

        // Escape cancels drag and restores column width, scrollLeft, and About edge.
        await page!.evaluate(`localStorage.removeItem("atom.panes")`);
        await page!.go(`${origin}/atoms/${deepest}`);
        expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
        await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
        await nextFrames(page!, 2);
        const escBefore = await page!.evaluate<{ hX: number; infoL: number; scrollL: number }>(`(() => {
          const h = document.querySelector('.split-handle.last').getBoundingClientRect();
          const info = document.querySelector('#atoms-columns-inspector').getBoundingClientRect();
          const c = document.querySelector('.columns');
          return { hX: h.left, infoL: info.left, scrollL: c.scrollLeft };
        })()`);
        await dragHandle(page!, '.split-handle.last', -40, { mode: "escape" });
        const escAfter = await page!.evaluate<{ hX: number; infoL: number; scrollL: number }>(`(() => {
          const h = document.querySelector('.split-handle.last').getBoundingClientRect();
          const info = document.querySelector('#atoms-columns-inspector').getBoundingClientRect();
          const c = document.querySelector('.columns');
          return { hX: h.left, infoL: info.left, scrollL: c.scrollLeft };
        })()`);
        expect(Math.abs(escAfter.hX - escBefore.hX), `vp=${vpWidth} escape hX`).toBeLessThanOrEqual(2);
        expect(Math.abs(escAfter.infoL - escBefore.infoL), `vp=${vpWidth} escape infoL`).toBeLessThanOrEqual(2);
        expect(Math.abs(escAfter.scrollL - escBefore.scrollL), `vp=${vpWidth} escape scrollL`).toBeLessThanOrEqual(1);

        // Blur cancels drag and restores scrollLeft and About edge.
        await dragHandle(page!, '.split-handle.last', 60, { mode: "blur" });
        const blurAfter = await page!.evaluate<{ hX: number; infoL: number; scrollL: number }>(`(() => {
          const h = document.querySelector('.split-handle.last').getBoundingClientRect();
          const info = document.querySelector('#atoms-columns-inspector').getBoundingClientRect();
          const c = document.querySelector('.columns');
          return { hX: h.left, infoL: info.left, scrollL: c.scrollLeft };
        })()`);
        expect(Math.abs(blurAfter.hX - escBefore.hX), `vp=${vpWidth} blur hX`).toBeLessThanOrEqual(2);
        expect(Math.abs(blurAfter.infoL - escBefore.infoL), `vp=${vpWidth} blur infoL`).toBeLessThanOrEqual(2);
        expect(Math.abs(blurAfter.scrollL - escBefore.scrollL), `vp=${vpWidth} blur scrollL`).toBeLessThanOrEqual(1);
      }

      // About open at 1000 px: second-last column narrower (-40) and wider (+60) move edge and About with the pointer while room remains.
      await setDesktop(page!, 1000, 800);
      for (const delta of [-40, 60] as const) {
        await page!.evaluate(`localStorage.removeItem("atom.panes")`);
        await page!.go(`${origin}/atoms/${deepest}`);
        expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
        await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
        await nextFrames(page!, 2);
        const secondLastSel = await page!.evaluate<string>(`(() => {
          const hs = [...document.querySelectorAll('.columns > .split-handle')];
          const name = hs.at(-2)?.getAttribute("data-split-name");
          return name ? '.split-handle[data-split-name="' + name + '"]' : '.columns > .split-handle:nth-last-of-type(2)';
        })()`);
        const secBefore = await page!.evaluate<{ hX: number; infoL: number; scrollL: number }>(`(() => {
          const h = document.querySelector(${JSON.stringify(secondLastSel)}).getBoundingClientRect();
          const info = document.querySelector('#atoms-columns-inspector').getBoundingClientRect();
          const c = document.querySelector('.columns');
          return { hX: h.left, infoL: info.left, scrollL: c.scrollLeft };
        })()`);
        let secMid = { hX: 0, infoL: 0, scrollL: 0 };
        await dragHandle(page!, secondLastSel, delta, {
          midCheck: async () => {
            secMid = await page!.evaluate(`(() => {
              const h = document.querySelector(${JSON.stringify(secondLastSel)}).getBoundingClientRect();
              const info = document.querySelector('#atoms-columns-inspector').getBoundingClientRect();
              const c = document.querySelector('.columns');
              return { hX: h.left, infoL: info.left, scrollL: c.scrollLeft };
            })()`);
          },
        });
        expect(Math.abs((secMid.hX - secBefore.hX) - delta), `second-last delta=${delta} edge`).toBeLessThanOrEqual(2);
        expect(Math.abs((secMid.infoL - secBefore.infoL) - delta), `second-last delta=${delta} About`).toBeLessThanOrEqual(2);
        expect(Math.abs(secMid.scrollL - secBefore.scrollL), `second-last delta=${delta} scrollLeft`).toBeLessThanOrEqual(1);
      }

      // Middle of strip: column 1 divider +60 with column 2 at leading edge must NOT re-snap scrollLeft.
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await setDesktop(page!, 1280, 800);
      await page!.go(`${origin}/atoms/${deepest}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
      // The page brings the last column into view once, in an effect after the columns are drawn: wait for it, or it undoes ours.
      expect(await page!.until(`document.querySelector('.columns').scrollLeft > 448`)).toBe(true);
      await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = 448; })()`);
      await nextFrames(page!, 2);
      const midBase = await handlePoint(page!, '.split-handle[data-split-name="column-1"]');
      const midPoint = await page!.evaluate<{ x: number; y: number; hit: string | null }>(`(() => {
        const sRect = document.querySelector('.columns').getBoundingClientRect();
        const x = Math.max(sRect.left + 3, ${JSON.stringify(midBase.x)});
        const y = ${JSON.stringify(midBase.y)};
        return { x, y, hit: document.elementFromPoint(x, y)?.closest('.split-handle')?.getAttribute('data-split-name') ?? null };
      })()`);
      expect(midPoint.hit).toBe("column-1");
      const midBefore = await page!.evaluate<{ scrollL: number; hX: number }>(`(() => {
        const c = document.querySelector('.columns');
        const h = document.querySelector('.split-handle[data-split-name="column-1"]').getBoundingClientRect();
        return { scrollL: c.scrollLeft, hX: h.left };
      })()`);
      let midAfterMove = { scrollL: 0, hX: 0 };
      // mouse-at: a divider at rest (handlePoint above), checked to be under the point
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: midPoint.x, y: midPoint.y, button: "left", buttons: 1, clickCount: 1 });
      await nextFrames(page!, 2);
      await mouseMoveSteps(page!, midPoint.x, midPoint.x + 60, midPoint.y, 5);
      await nextFrames(page!, 2);
      midAfterMove = await page!.evaluate(`(() => {
        const c = document.querySelector('.columns');
        const h = document.querySelector('.split-handle[data-split-name="column-1"]').getBoundingClientRect();
        return { scrollL: c.scrollLeft, hX: h.left };
      })()`);
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: midPoint.x + 60, y: midPoint.y, button: "left", buttons: 0, clickCount: 1 });
      expect(Math.abs(midAfterMove.scrollL - midBefore.scrollL), "middle drag scrollLeft unchanged").toBeLessThanOrEqual(1);
      expect(Math.abs((midAfterMove.hX - midBefore.hX) - 60), "middle drag edge follows pointer").toBeLessThanOrEqual(2);

      // Motion allowed: releasing a narrowed last column eases the strip back via .settling and clears .settling on transitionend.
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await setDesktop(page!, 1280, 800, "no-preference");
      await page!.go(`${origin}/atoms/${deepest}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
      await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
      await nextFrames(page!, 2);
      const hpSettle = await handlePoint(page!, '.split-handle.last');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpSettle.x, y: hpSettle.y, button: "left", buttons: 1, clickCount: 1 });
      await nextFrames(page!, 2);
      await mouseMoveSteps(page!, hpSettle.x, hpSettle.x - 40, hpSettle.y, 5);
      await nextFrames(page!, 2);
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpSettle.x - 40, y: hpSettle.y, button: "left", buttons: 0, clickCount: 1 });
      const sawSettling = await page!.evaluate<boolean>(`document.querySelector('.columns').classList.contains("settling")`);
      expect(sawSettling).toBe(true);
      expect(await page!.until(`!document.querySelector('.columns').classList.contains("settling")`)).toBe(true);

      // After End on last column divider at 1280, the divider must remain in view inside .columns.
      await setDesktop(page!, 1280, 800, "reduce");
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await page!.go(`${origin}/atoms/${deepest}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
      await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; document.querySelector('.split-handle.last').focus(); })()`);
      await dispatchKey(page!, "End", "End", 35);
      await nextFrames(page!, 3);
      const endInView = await page!.evaluate<{ hRight: number; stripRight: number }>(`(() => {
        const h = document.querySelector('.split-handle.last').getBoundingClientRect();
        const s = document.querySelector('.columns').getBoundingClientRect();
        return { hRight: h.right, stripRight: s.right };
      })()`);
      expect(endInView.hRight).toBeLessThanOrEqual(endInView.stripRight + 2);

      // Fitting a long name at the strip's end with About open (strip full, edge stands still) and pressing once the animation starts moving keeps the hold alive past the old animation end.
      const deepLong = (
        await k.create({
          parent_id: deepest,
          doc: { name: "Very Long Quarterly Planning Checklist At The Deepest Folder.md", type: "atom.file.markdown", text: "# Deep" },
        })
      ).id;
      try {
        await setDesktop(page!, 1280, 800, "no-preference");
        await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
        await page!.go(`${origin}/atoms/${deepest}`);
        expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7 && document.querySelector('.column.last .col-row-name') !== null`)).toBe(true);
        const restoreAnim = await widenPaneAnimations(page!, 6);
        try {
          await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; document.querySelector('.split-handle.last').focus(); })()`);
          await nextFrames(page!, 2);
          const startW = await page!.evaluate<number>(`document.querySelector('.column.last').getBoundingClientRect().width`);
          expect(Math.abs(Math.round(startW) - 224), `expected fresh 224 px last column, got ${startW}`).toBeLessThanOrEqual(2);
          await dispatchKey(page!, "Enter", "Enter", 13);
          expect(
            await page!.until(`(() => { const col = document.querySelector('.column.last'); return !!col && col.classList.contains("split-animating") && Math.abs(col.getBoundingClientRect().width - ${JSON.stringify(startW)}) > 4; })()`),
            "last column fit animation started moving",
          ).toBe(true);
          const hpAnim = await handlePoint(page!, '.split-handle.last');
          const beforePress = await page!.evaluate<{ wasAnimating: boolean; targetPx: number }>(`(() => {
            const col = document.querySelector('.column.last');
            const h = document.querySelector('.split-handle.last');
            return {
              wasAnimating: !!col && col.classList.contains("split-animating"),
              targetPx: Number(h?.getAttribute("aria-valuenow")),
            };
          })()`);
          expect(beforePress.wasAnimating, "split-animating active before press").toBe(true);
          await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpAnim.x, y: hpAnim.y, button: "left", buttons: 1, clickCount: 1 });
          const afterPress = await page!.evaluate<{ dragging: boolean; frozenPx: number }>(`(() => {
            const col = document.querySelector('.column.last');
            const h = document.querySelector('.split-handle.last');
            return {
              dragging: !!h && h.classList.contains("dragging"),
              frozenPx: col ? col.getBoundingClientRect().width : 0,
            };
          })()`);
          expect(afterPress.dragging, "press landed on last handle during fit").toBe(true);
          expect(
            Math.abs(afterPress.frozenPx - beforePress.targetPx),
            `press froze fit mid-flight (${afterPress.frozenPx.toFixed(1)} vs target ${beforePress.targetPx})`,
          ).toBeGreaterThan(4);
          // timer-wait: confirm .columns.held does not drop while dragging past the fit animation
          await Bun.sleep(1800);
          const stillHeld = await page!.evaluate<boolean>(`document.querySelector('.columns').classList.contains("held")`);
          const animBefore = await page!.evaluate<{ hX: number; scrollL: number }>(`(() => {
            const h = document.querySelector('.split-handle.last').getBoundingClientRect();
            const c = document.querySelector('.columns');
            return { hX: h.left, scrollL: c.scrollLeft };
          })()`);
          await mouseMoveSteps(page!, hpAnim.x, hpAnim.x - 60, hpAnim.y, 5);
          await nextFrames(page!, 2);
          const animMid = await page!.evaluate<{ hX: number; scrollL: number }>(`(() => {
            const h = document.querySelector('.split-handle.last').getBoundingClientRect();
            const c = document.querySelector('.columns');
            return { hX: h.left, scrollL: c.scrollLeft };
          })()`);
          await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpAnim.x - 60, y: hpAnim.y, button: "left", buttons: 0, clickCount: 1 });
          expect(stillHeld, "hold survives past old fit animation end").toBe(true);
          expect(Math.abs((animMid.hX - animBefore.hX) - (-60)), `post-fit press edge follows pointer -60 (${animBefore.hX}->${animMid.hX})`).toBeLessThanOrEqual(2);
          expect(Math.abs(animMid.scrollL - animBefore.scrollL), `post-fit press scrollLeft steady (${animBefore.scrollL}->${animMid.scrollL})`).toBeLessThanOrEqual(1);
        } finally {
          await restoreAnim();
        }
      } finally {
        await k.remove(deepLong).catch(() => {});
      }
    } finally {
      for (const id of chain.reverse()) {
        await k.remove(id).catch(() => {});
      }
    }
  }, 60_000);

  test("UX23: limits, 1000 px over-drag never closes, divider keys, ninth column unpersisted, roving tab stop across paths, and narrow column overlay fade", async () => {
    const k = atom!.kernel;
    const chain: Id[] = [];
    let parent = folderB;
    for (let i = 1; i <= 6; i++) {
      const f = await k.create({ parent_id: parent, doc: { name: `Deep${i}`, type: "atom.folder" } });
      chain.push(f.id);
      parent = f.id;
    }
    const deepest = chain.at(-1)!;
    const vegFolder = (await k.create({ parent_id: folderA, doc: { name: "Vegetables", type: "atom.folder" } })).id;
    try {
      await setDesktop(page!, 1280, 800);
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await page!.go(`${origin}/atoms/${folderB}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 3`)).toBe(true);

      // Limits (176 px min, room minus About max) and dragging 1,000 px past either side never closes a column.
      const startCount = await page!.evaluate<number>(`document.querySelectorAll('.columns > .column').length`);
      const limits = await page!.evaluate<{ min: number; max: number; mainW: number; infoW: number }>(`(() => {
        const h = document.querySelector('.split-handle[data-split-name="column-1"]');
        return {
          min: Number(h.getAttribute("aria-valuemin")),
          max: Number(h.getAttribute("aria-valuemax")),
          mainW: Math.round(document.querySelector('.atoms-columns').getBoundingClientRect().width),
          infoW: Math.round(document.querySelector('#atoms-columns-inspector').getBoundingClientRect().width),
        };
      })()`);
      expect(limits.min).toBe(176);
      expect(Math.abs(limits.max - (limits.mainW - 352))).toBeLessThanOrEqual(2);

      await dragHandle(page!, '.split-handle[data-split-name="column-1"]', -1000);
      expect(await page!.evaluate<number>(`document.querySelectorAll('.columns > .column').length`)).toBe(startCount);
      expect(Math.abs(await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-1').getBoundingClientRect().width)`) - limits.min)).toBeLessThanOrEqual(2);

      await dragHandle(page!, '.split-handle[data-split-name="column-1"]', 1000);
      expect(await page!.evaluate<number>(`document.querySelectorAll('.columns > .column').length`)).toBe(startCount);
      expect(Math.abs(await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-1').getBoundingClientRect().width)`) - limits.max)).toBeLessThanOrEqual(2);

      // CSS clamp caps a stored 43 rem width at 1000 px so About keeps its room beside the strip.
      await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ "column-1": 43 }))`);
      await setDesktop(page!, 1000, 800);
      await page!.go(`${origin}/atoms/${folderB}`);
      expect(await page!.until(`document.querySelector('#atoms-col-1') !== null && document.querySelector('#atoms-columns-inspector') !== null`)).toBe(true);
      await nextFrames(page!, 2);
      const clamped = await page!.evaluate<{ colW: number; mainW: number; infoW: number }>(`({
        colW: Math.round(document.querySelector('#atoms-col-1').getBoundingClientRect().width),
        mainW: Math.round(document.querySelector('.atoms-columns').getBoundingClientRect().width),
        infoW: Math.round(document.querySelector('#atoms-columns-inspector').getBoundingClientRect().width),
      })`);
      expect(clamped.colW).toBeLessThanOrEqual(clamped.mainW - 352 + 2);
      expect(clamped.infoW).toBeGreaterThanOrEqual(350);
      await setDesktop(page!, 1280, 800);

      // Keyboard ArrowLeft, ArrowRight, Home, End, Enter (fit + reset) on column-2.
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await page!.go(`${origin}/atoms/${folderB}`);
      expect(await page!.until(`document.querySelector('.split-handle[data-split-name="column-2"]') !== null`)).toBe(true);
      await page!.evaluate(`document.querySelector('.split-handle[data-split-name="column-2"]').focus()`);
      await dispatchKey(page!, "ArrowRight", "ArrowRight", 39);
      expect(await page!.until(`Math.round(document.querySelector('#atoms-col-2').getBoundingClientRect().width) >= 238`)).toBe(true);
      const wRight = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-2').getBoundingClientRect().width)`);
      expect(wRight).toBeGreaterThanOrEqual(238);
      await dispatchKey(page!, "ArrowLeft", "ArrowLeft", 37);
      await nextFrames(page!, 2);
      const wLeft = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-2').getBoundingClientRect().width)`);
      expect(Math.abs(wLeft - 224)).toBeLessThanOrEqual(2);
      await dispatchKey(page!, "Home", "Home", 36);
      await nextFrames(page!, 2);
      expect(Math.abs(await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-2').getBoundingClientRect().width)`) - 176)).toBeLessThanOrEqual(2);
      await dispatchKey(page!, "End", "End", 35);
      await nextFrames(page!, 2);
      const maxCol2 = await page!.evaluate<number>(`Number(document.querySelector('.split-handle[data-split-name="column-2"]').getAttribute("aria-valuemax"))`);
      expect(Math.abs(await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-2').getBoundingClientRect().width)`) - maxCol2)).toBeLessThanOrEqual(2);
      await dispatchKey(page!, "Enter", "Enter", 13);
      await nextFrames(page!, 3);
      const fitTrunc = await page!.evaluate<number>(`(() => {
        const name = [...document.querySelector('#atoms-col-2').querySelectorAll('.col-row-name')].find(el => el.textContent?.includes("Very Long Annual Planning Checklist"));
        return name ? name.scrollWidth - name.clientWidth : 999;
      })()`);
      expect(fitTrunc).toBeLessThanOrEqual(1);
      await dispatchKey(page!, "Enter", "Enter", 13);
      await nextFrames(page!, 3);
      expect(Math.abs(await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-2').getBoundingClientRect().width)`) - 224)).toBeLessThanOrEqual(2);

      // Ninth column (no data-split-name) resizes without persisting to localStorage["atom.panes"].
      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await page!.go(`${origin}/atoms/${deepest}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 9`)).toBe(true);
      await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
      await nextFrames(page!, 2);
      const col8Start = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-8').getBoundingClientRect().width)`);
      const hasSplitName = await page!.evaluate<string | null>(`document.querySelector('#atoms-col-8 + .split-handle').getAttribute("data-split-name")`);
      expect(hasSplitName).toBeNull();
      await dragHandle(page!, '#atoms-col-8 + .split-handle', 60);
      const col8After = await page!.evaluate<number>(`Math.round(document.querySelector('#atoms-col-8').getBoundingClientRect().width)`);
      expect(col8After).toBeGreaterThanOrEqual(col8Start + 40);
      expect(await page!.evaluate<string | null>(`localStorage.getItem("atom.panes")`)).toBeNull();

      // Exactly one roving tab stop after focusing a deep divider and after moving to a shorter path.
      await page!.evaluate(`document.querySelector('#atoms-col-8 + .split-handle').focus()`);
      await nextFrames(page!, 2);
      expect(await page!.evaluate<number>(`document.querySelectorAll('.columns > .split-handle[tabindex="0"]').length`)).toBe(1);
      await page!.go(`${origin}/atoms/${folderA}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length === 2`)).toBe(true);
      expect(await page!.evaluate<number>(`document.querySelectorAll('.columns > .split-handle[tabindex="0"]').length`)).toBe(1);

      // Narrow column (11rem) overlays "…" inset by --space-2 with --row-ground fade; 14rem keeps flex layout unchanged.
      await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ "column-1": 11 }))`);
      await page!.go(`${origin}/atoms/${folderA}`);
      expect(await page!.until(`document.querySelector('#atoms-col-1 .col-row-wrap .row-dots-btn') !== null`)).toBe(true);
      const narrowDots = await page!.evaluate<{ pos: string; bgImg: string; endInset: string }>(`(() => {
        const btn = document.querySelector('#atoms-col-1 .col-row-wrap .row-dots-btn');
        const cs = getComputedStyle(btn);
        return { pos: cs.position, bgImg: getComputedStyle(btn, "::before").backgroundImage, endInset: cs.insetInlineEnd };
      })()`);
      expect(narrowDots.pos).toBe("absolute");
      expect(narrowDots.bgImg).toContain("linear-gradient");
      expect(narrowDots.endInset).toBe("8px");

      await page!.evaluate(`localStorage.removeItem("atom.panes")`);
      await page!.go(`${origin}/atoms/${folderA}`);
      expect(await page!.until(`document.querySelector('#atoms-col-1 .col-row-wrap .row-dots-btn') !== null`)).toBe(true);
      const normalDotsPos = await page!.evaluate<string>(`getComputedStyle(document.querySelector('#atoms-col-1 .col-row-wrap .row-dots-btn')).position`);
      expect(normalDotsPos).toBe("static");

      // Classic 15 px scrollbar deducted from an untouched 14 rem column leaves "..." static (never narrow).
      // Account for any real scrollbar gutter already reserved by the platform (e.g. Linux headless Chromium).
      const scrollbarCheck = await page!.evaluate<{ borderW: number; contentW: number; dotsPos: string }>(`(() => {
        const col = document.querySelector('#atoms-col-1');
        const prev = col.style.paddingInlineEnd;
        const cs0 = getComputedStyle(col);
        const gutter = Math.max(0, Math.round(col.offsetWidth - col.clientWidth - parseFloat(cs0.borderLeftWidth) - parseFloat(cs0.borderRightWidth)));
        const extra = Math.max(0, 15 - gutter);
        if (extra > 0) col.style.paddingInlineEnd = extra + "px";
        const cs = getComputedStyle(col);
        const borderW = Math.round(col.getBoundingClientRect().width);
        const contentW = Math.round(col.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
        const dotsPos = getComputedStyle(col.querySelector('.col-row-wrap .row-dots-btn')).position;
        col.style.paddingInlineEnd = prev;
        return { borderW, contentW, dotsPos };
      })()`);
      expect(Math.abs(scrollbarCheck.borderW - 224)).toBeLessThanOrEqual(2);
      expect(scrollbarCheck.contentW).toBeLessThanOrEqual(209);
      expect(scrollbarCheck.dotsPos).toBe("static");

      // Releasing a narrowed last column at the strip's end (motion allowed) never jumps backward or pushes divider under About.
      for (const scenario of [
        { vp: 1000, aboutOpen: true },
        { vp: 1280, aboutOpen: true },
        { vp: 1280, aboutOpen: false },
        { vp: 1000, aboutOpen: false },
      ] as const) {
        await page!.evaluate(`localStorage.removeItem("atom.panes")`);
        await setDesktop(page!, scenario.vp, 800, "no-preference");
        await page!.go(`${origin}/atoms/${deepest}`);
        expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 7`)).toBe(true);
        if (!scenario.aboutOpen) {
          await page!.evaluate(`if (document.querySelector('#atoms-columns-inspector')) document.querySelector('button[aria-label="Info"]').click()`);
          expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
        } else {
          await page!.evaluate(`if (!document.querySelector('#atoms-columns-inspector')) document.querySelector('button[aria-label="Info"]').click()`);
          expect(await page!.until(`document.querySelector('#atoms-columns-inspector') !== null`)).toBe(true);
        }
        await page!.evaluate(`(() => { const c = document.querySelector('.columns'); c.scrollLeft = c.scrollWidth; })()`);
        await nextFrames(page!, 2);
        const hp = await handlePoint(page!, '.split-handle.last');
        await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", buttons: 1, clickCount: 1 });
        await nextFrames(page!, 2);
        await mouseMoveSteps(page!, hp.x, hp.x - 40, hp.y, 5);
        await nextFrames(page!, 2);
        const beforeRelease = await page!.evaluate<{ scrollL: number; stripW: number }>(`(() => {
          const c = document.querySelector('.columns');
          return { scrollL: c.scrollLeft, stripW: c.getBoundingClientRect().width };
        })()`);
        await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp.x - 40, y: hp.y, button: "left", buttons: 0, clickCount: 1 });
        const frames = await page!.evaluate<Array<{ hRight: number; stripRight: number; scrollL: number; stripW: number }>>(`new Promise(resolve => {
          const out = [];
          let n = 0;
          const step = () => {
            const c = document.querySelector('.columns');
            const h = document.querySelector('.split-handle.last').getBoundingClientRect();
            const s = c.getBoundingClientRect();
            out.push({ hRight: h.right, stripRight: s.right, scrollL: c.scrollLeft, stripW: s.width });
            if (++n >= 16) return resolve(out);
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        })`);
        const tag = `vp=${scenario.vp} about=${scenario.aboutOpen}`;
        for (const f of frames) {
          expect(f.hRight, `${tag} divider past strip edge`).toBeLessThanOrEqual(f.stripRight + 2);
          const edgeDelta = Math.abs(f.stripW - beforeRelease.stripW);
          const scrollBack = Math.max(0, beforeRelease.scrollL - f.scrollL);
          expect(scrollBack, `${tag} scroll jumped back ${scrollBack} > edge delta ${edgeDelta}`).toBeLessThanOrEqual(edgeDelta + 2);
        }
        expect(await page!.until(`!document.querySelector('.columns').classList.contains("settling")`), tag).toBe(true);
      }

      // All eight persisted column keys (column-0..column-7) survive reload with matching widths and initial aria-valuenow.
      const savedEight: Record<string, number> = {
        "column-0": 12,
        "column-1": 13,
        "column-2": 15,
        "column-3": 12.5,
        "column-4": 14.5,
        "column-5": 11.5,
        "column-6": 16,
        "column-7": 13.5,
      };
      await setDesktop(page!, 1280, 800, "reduce");
      await page!.evaluate(`localStorage.setItem("atom.panes", ${JSON.stringify(JSON.stringify(savedEight))})`);
      await page!.go(`${origin}/atoms/${deepest}`);
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 8`)).toBe(true);
      await page!.reload();
      expect(await page!.until(`document.querySelectorAll('.columns > .column').length >= 8`)).toBe(true);
      await nextFrames(page!, 2);
      const eightCheck = await page!.evaluate<Array<{ key: string; w: number; exp: number; now: number }>>(`(() => {
        const saved = ${JSON.stringify(savedEight)};
        return Object.entries(saved).map(([key, rem]) => {
          const h = document.querySelector('.split-handle[data-split-name="' + key + '"]');
          const col = h?.previousElementSibling;
          return {
            key,
            w: Math.round(col?.getBoundingClientRect().width ?? 0),
            exp: Math.round(rem * 16),
            now: Number(h?.getAttribute("aria-valuenow") ?? -1),
          };
        });
      })()`);
      for (const row of eightCheck) {
        expect(Math.abs(row.w - row.exp), `${row.key} width`).toBeLessThanOrEqual(2);
        expect(Math.abs(row.now - row.w), `${row.key} aria-valuenow`).toBeLessThanOrEqual(1);
      }

      // Narrow column (11rem) Draft dot and double-click fit -> reset round-trip (without and with a draft row).
      await page!.evaluate(`localStorage.setItem("atom.panes", JSON.stringify({ "column-2": 11 }))`);
      await page!.go(`${origin}/atoms/${folderB}`);
      expect(await page!.until(`document.querySelector('.column.last .col-row-name') !== null && Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 176) <= 2`)).toBe(true);
      const hpFit1 = await handlePoint(page!, '.split-handle.last');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpFit1.x, y: hpFit1.y, button: "left", clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpFit1.x, y: hpFit1.y, button: "left", clickCount: 2 });
      expect(await page!.until(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width) > 300`)).toBe(true);
      const fittedNoDraft = await page!.evaluate<number>(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width)`);
      const hpFit2 = await handlePoint(page!, '.split-handle.last');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpFit2.x, y: hpFit2.y, button: "left", clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpFit2.x, y: hpFit2.y, button: "left", clickCount: 2 });
      expect(await page!.until(`Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 224) <= 2`), `expected narrow reset to 224 after fitting to ${fittedNoDraft}`).toBe(true);

      // Now mark longNote as a draft and repeat from 11rem: Draft renders as a dot with solid background behind "...", and double-click fits then resets to 224 px.
      expect((await adminAsk("PUT", `/api/v1/atoms/${longNote}/draft`, { text: "Draft text", revision: 1, base: null })).status).toBe(200);
      try {
        // Flush the previous double-click reset's pending debounced clear before seeding a fresh narrow width.
        await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ "column-2": 11 }));`);
        await page!.go(`${origin}/atoms/${folderB}`);
        expect(await page!.until(`document.querySelector('.column.last .tree-draft') !== null && Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 176) <= 2`)).toBe(true);
        const draftDot = await page!.evaluate<{ w: number; h: number; bgImg: string }>(`(() => {
          const d = document.querySelector('.column.last .tree-draft');
          const r = d.getBoundingClientRect();
          const btn = d.closest('.col-row-wrap').querySelector('.row-dots-btn');
          return { w: Math.round(r.width), h: Math.round(r.height), bgImg: getComputedStyle(btn, "::before").backgroundImage };
        })()`);
        expect(draftDot.w).toBeLessThanOrEqual(10);
        expect(draftDot.h).toBeLessThanOrEqual(10);
        expect(draftDot.bgImg).toBe("none");

        const hpD1 = await handlePoint(page!, '.split-handle.last');
        await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpD1.x, y: hpD1.y, button: "left", clickCount: 2 });
        await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpD1.x, y: hpD1.y, button: "left", clickCount: 2 });
        expect(await page!.until(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width) > 300`)).toBe(true);
        const fittedWithDraft = await page!.evaluate<number>(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width)`);
        const hpD2 = await handlePoint(page!, '.split-handle.last');
        await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpD2.x, y: hpD2.y, button: "left", clickCount: 2 });
        await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpD2.x, y: hpD2.y, button: "left", clickCount: 2 });
        expect(await page!.until(`Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 224) <= 2`), `expected narrow draft reset to 224 after fitting to ${fittedWithDraft}`).toBe(true);
      } finally {
        await adminAsk("DELETE", `/api/v1/atoms/${longNote}/draft`).catch(() => {});
      }
    } finally {
      await k.remove(vegFolder).catch(() => {});
      for (const id of chain.reverse()) {
        await k.remove(id).catch(() => {});
      }
    }
  }, 60_000);

  test("UX4, UX23: arrow navigation skips handles, roving tabIndex keeps one divider in Tab order, About toggle preserves columns, and print shows only last column + About", async () => {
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
    await expectFocus(page!, `document.activeElement?.closest('.column')?.id === "atoms-col-1"`);
    await dispatchKey(page!, "ArrowLeft", "ArrowLeft", 37);
    await nextFrames(page!, 2);
    await expectFocus(page!, `document.activeElement?.closest('.column')?.id === "atoms-col-0"`);

    // Closing and reopening About keeps the exact same .columns node mounted.
    await page!.evaluate(`window.__origCols = document.querySelector('.columns');`);
    await page!.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
    expect(await page!.until(`document.querySelector('#atoms-columns-inspector') === null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('.columns') === window.__origCols`)).toBe(true);
    await page!.evaluate(`document.querySelector('button[aria-label="Info"]').click()`);
    expect(await page!.until(`document.querySelector('#atoms-columns-inspector') !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('.columns') === window.__origCols`)).toBe(true);

    // Print keeps only the last column and About visible and hides split handles.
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

  test("UX23: unmounting a held column divider while split-drag chunk is still pending clears strip hold", async () => {
    let holdSplitChunk = true;
    let releaseSplitChunk: () => void = () => {};
    const splitGate = new Promise<void>(r => {
      releaseSplitChunk = r;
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
      await p2.go(`${proxyOrigin}/atoms/${folderB}`);
      expect(await p2.until(`document.querySelector('#atoms-col-2') !== null && document.querySelector('.split-handle[data-split-name="column-2"]') !== null`)).toBe(true);
      const hp = await handlePoint(p2, '.split-handle[data-split-name="column-2"]');
      await p2.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp.x, y: hp.y, button: "left", buttons: 1, clickCount: 1 });
      await nextFrames(p2, 1);
      expect(await p2.evaluate<boolean>(`document.querySelector('.columns').classList.contains("held") && document.body.classList.contains("split-dragging")`)).toBe(true);
      // Select Projects in column 0 so column 2 and its divider unmount while split-drag is still loading.
      expect(await clickWhen(p2, `[...document.querySelectorAll('#atoms-col-0 .col-row')].find(el => el.textContent?.includes("Projects"))`)).toBe(true);
      expect(await p2.until(`document.querySelector('#atoms-col-2') === null`)).toBe(true);
      const afterUnmount = await p2.evaluate<{ held: boolean; stripHeld: string; bodyDrag: boolean }>(`(() => {
        const s = document.querySelector('.columns');
        return {
          held: s.classList.contains("held"),
          stripHeld: s.style.getPropertyValue("--strip-held"),
          bodyDrag: document.body.classList.contains("split-dragging"),
        };
      })()`);
      expect(afterUnmount).toEqual({ held: false, stripHeld: "", bodyDrag: false });
    } finally {
      holdSplitChunk = false;
      releaseSplitChunk();
      await p2.close();
      proxy.stop(true);
    }
  }, 60_000);

  test("UX23: narrow system column hides Protected tag word so row names stay readable and fit/reset returns to 224 px", async () => {
    const sys = await adminAsk("GET", "/api/v1/urn/system");
    expect(sys.status).toBe(200);
    const sysId = sys.body.id as string;
    expect((await adminAsk("PUT", "/api/v1/me/prefs", { show_system_atoms: true })).status).toBe(200);
    try {
      await setDesktop(page!, 1280, 800, "reduce");
      await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.setItem("atom.panes", JSON.stringify({ "column-1": 11 }));`);
      await page!.go(`${origin}/atoms/${sysId}`);
      expect(await page!.until(`document.querySelectorAll('.column.last .col-row .visually-hidden').length > 0 && Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 176) <= 2`)).toBe(true);
      await nextFrames(page!, 2);

      const protectedCheck = await page!.evaluate<Array<{ name: string; cut: number; hasTag: boolean }>>(`(() => {
        return [...document.querySelectorAll('.column.last .col-row')].filter(r => r.querySelector('.visually-hidden')).map(r => {
          const n = r.querySelector('.col-row-name');
          return {
            name: (n?.textContent ?? "").trim(),
            cut: n ? n.scrollWidth - n.clientWidth : 999,
            hasTag: r.querySelector('.col-row-tag') !== null,
          };
        });
      })()`);
      expect(protectedCheck.length).toBeGreaterThan(0);
      for (const row of protectedCheck) {
        expect(row.cut, `protected row ${row.name} name cut`).toBeLessThanOrEqual(1);
        expect(row.hasTag, `protected row ${row.name} duplicate tag`).toBe(false);
      }

      const hp1 = await handlePoint(page!, '.split-handle.last');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp1.x, y: hp1.y, button: "left", clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp1.x, y: hp1.y, button: "left", clickCount: 2 });
      expect(await page!.until(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width) > 190`)).toBe(true);
      const fittedW = await page!.evaluate<number>(`Math.round(document.querySelector('.column.last').getBoundingClientRect().width)`);
      const hp2 = await handlePoint(page!, '.split-handle.last');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hp2.x, y: hp2.y, button: "left", clickCount: 2 });
      expect(await page!.until(`Math.abs(Math.round(document.querySelector('.column.last').getBoundingClientRect().width) - 224) <= 2`), `expected narrow protected reset to 224 after fitting to ${fittedW}`).toBe(true);
    } finally {
      await adminAsk("PUT", "/api/v1/me/prefs", { show_system_atoms: false }).catch(() => {});
    }
  }, 45_000);

  test("UX23: interrupting a column fit or reset with a third click or Escape restores the target width and matching ARIA", async () => {
    await setDesktop(page!, 1280, 800, "no-preference");
    await page!.evaluate(`window.dispatchEvent(new Event("pagehide")); localStorage.removeItem("atom.panes");`);
    await page!.go(`${origin}/atoms/${folderB}`);
    expect(await page!.until(`document.querySelector('.column.last .col-row-name') !== null`)).toBe(true);
    await nextFrames(page!, 2);

    const readCol2 = () =>
      page!.evaluate<{ shown: number; inlineW: string; ariaNow: number; stored: number | null }>(`(() => {
        const h = document.querySelector('.split-handle[data-split-name="column-2"]');
        const col = document.querySelector('#atoms-col-2');
        const panes = JSON.parse(localStorage.getItem("atom.panes") || "{}");
        return {
          shown: Math.round(col.getBoundingClientRect().width),
          inlineW: col.style.getPropertyValue("--split-w"),
          ariaNow: Number(h.getAttribute("aria-valuenow")),
          stored: typeof panes["column-2"] === "number" ? Math.round(panes["column-2"] * 16) : null,
        };
      })()`);

    const moveSameFrame = (sel: string, fromX: number, toX: number, y: number) =>
      page!.evaluate(`(() => {
        const h = document.querySelector(${JSON.stringify(sel)});
        for (let i = 1; i <= 4; i++) {
          const x = ${fromX} + (${toX} - ${fromX}) * (i / 4);
          h.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", clientX: x, clientY: ${y} }));
        }
      })()`);

    const restoreAnim = await widenPaneAnimations(page!, 6);
    try {
      // 1. Third click during a fit restores the fit target.
      const fitStartW = await page!.evaluate<number>(`document.querySelector('#atoms-col-2').getBoundingClientRect().width`);
      const hpFit = await handlePoint(page!, '.split-handle[data-split-name="column-2"]');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpFit.x, y: hpFit.y, button: "left", buttons: 1, clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpFit.x, y: hpFit.y, button: "left", buttons: 0, clickCount: 2 });
      expect(
        await page!.until(`(() => { const col = document.querySelector('#atoms-col-2'); return !!col && col.classList.contains("split-animating") && Math.abs(col.getBoundingClientRect().width - ${JSON.stringify(fitStartW)}) > 4; })()`),
        "column fit animation active",
      ).toBe(true);
      const p3Fit = await pressAnimatedHandle(page!, '.split-handle[data-split-name="column-2"]', '#atoms-col-2');
      expect(p3Fit.wasAnimating, "column fit animating before third click").toBe(true);
      expect(p3Fit.dragging, "third click landed during column fit").toBe(true);
      expect(Math.abs(p3Fit.frozenPx - p3Fit.targetPx), `column fit frozen ${p3Fit.frozenPx.toFixed(1)} vs target ${p3Fit.targetPx}`).toBeGreaterThan(4);
      await releaseAnimatedHandle(page!, '.split-handle[data-split-name="column-2"]', p3Fit.x, p3Fit.y);
      expect(await page!.until(`(() => { const col = document.querySelector('#atoms-col-2'); return !!col && !col.classList.contains("split-animating") && Math.abs(col.getBoundingClientRect().width - ${JSON.stringify(p3Fit.targetPx)}) <= 2 && localStorage.getItem("atom.panes") !== null; })()`)).toBe(true);
      const afterFitClick = await readCol2();
      expect(afterFitClick.stored, "column fit stored target").not.toBeNull();
      expect(Math.abs(afterFitClick.shown - afterFitClick.stored!), `column fit shown ${afterFitClick.shown} vs kept ${afterFitClick.stored}`).toBeLessThanOrEqual(2);
      expect(Math.abs(afterFitClick.ariaNow - afterFitClick.shown), `column fit aria ${afterFitClick.ariaNow} vs shown ${afterFitClick.shown}`).toBeLessThanOrEqual(2);
      const fitInView = await page!.evaluate<{ hRight: number; stripRight: number }>(`(() => {
        const h = document.querySelector('.split-handle[data-split-name="column-2"]').getBoundingClientRect();
        const s = document.querySelector('.columns').getBoundingClientRect();
        return { hRight: h.right, stripRight: s.right };
      })()`);
      expect(fitInView.hRight, "interrupted fit divider stays in view").toBeLessThanOrEqual(fitInView.stripRight + 2);

      // 2. Third click during a reset restores default 224 px.
      const resetStartW = await page!.evaluate<number>(`document.querySelector('#atoms-col-2').getBoundingClientRect().width`);
      const hpReset = await handlePoint(page!, '.split-handle[data-split-name="column-2"]');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpReset.x, y: hpReset.y, button: "left", buttons: 1, clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpReset.x, y: hpReset.y, button: "left", buttons: 0, clickCount: 2 });
      expect(
        await page!.until(`(() => { const col = document.querySelector('#atoms-col-2'); return !!col && col.classList.contains("split-animating") && Math.abs(col.getBoundingClientRect().width - ${JSON.stringify(resetStartW)}) > 4; })()`),
        "column reset animation active",
      ).toBe(true);
      const p3Reset = await pressAnimatedHandle(page!, '.split-handle[data-split-name="column-2"]', '#atoms-col-2');
      expect(p3Reset.wasAnimating, "column reset animating before third click").toBe(true);
      expect(p3Reset.dragging, "third click landed during column reset").toBe(true);
      expect(Math.abs(p3Reset.frozenPx - p3Reset.targetPx), `column reset frozen ${p3Reset.frozenPx.toFixed(1)} vs target ${p3Reset.targetPx}`).toBeGreaterThan(4);
      await releaseAnimatedHandle(page!, '.split-handle[data-split-name="column-2"]', p3Reset.x, p3Reset.y);
      expect(await page!.until(`(() => { const col = document.querySelector('#atoms-col-2'); const panes = JSON.parse(localStorage.getItem("atom.panes") || "{}"); return !!col && !col.classList.contains("split-animating") && Math.abs(col.getBoundingClientRect().width - 224) <= 2 && col.style.getPropertyValue("--split-w") === "" && typeof panes["column-2"] !== "number"; })()`)).toBe(true);
      const afterResetClick = await readCol2();
      expect(Math.abs(afterResetClick.shown - 224), `column reset shown ${afterResetClick.shown}`).toBeLessThanOrEqual(2);
      expect(afterResetClick.inlineW).toBe("");
      expect(afterResetClick.stored).toBeNull();
      expect(Math.abs(afterResetClick.ariaNow - 224), `column reset aria ${afterResetClick.ariaNow}`).toBeLessThanOrEqual(2);

      // 3. Drag begun during a fit and cancelled with Escape restores the fit target.
      const escStartW = await page!.evaluate<number>(`document.querySelector('#atoms-col-2').getBoundingClientRect().width`);
      const hpEscStart = await handlePoint(page!, '.split-handle[data-split-name="column-2"]');
      await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hpEscStart.x, y: hpEscStart.y, button: "left", buttons: 1, clickCount: 2 });
      await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hpEscStart.x, y: hpEscStart.y, button: "left", buttons: 0, clickCount: 2 });
      expect(
        await page!.until(`(() => { const col = document.querySelector('#atoms-col-2'); return !!col && col.classList.contains("split-animating") && Math.abs(col.getBoundingClientRect().width - ${JSON.stringify(escStartW)}) > 4; })()`),
        "column Escape fit animation active",
      ).toBe(true);
      const pEsc = await pressAnimatedHandle(page!, '.split-handle[data-split-name="column-2"]', '#atoms-col-2');
      expect(pEsc.wasAnimating, "column Escape fit animating before press").toBe(true);
      expect(pEsc.dragging, "press landed before Escape during column fit").toBe(true);
      expect(Math.abs(pEsc.frozenPx - pEsc.targetPx), `column Escape fit frozen ${pEsc.frozenPx.toFixed(1)} vs target ${pEsc.targetPx}`).toBeGreaterThan(4);
      await moveSameFrame('.split-handle[data-split-name="column-2"]', pEsc.x, pEsc.x - 40, pEsc.y);
      await dispatchKey(page!, "Escape", "Escape", 27);
      expect(await page!.until(`(() => { const col = document.querySelector('#atoms-col-2'); return !!col && !col.classList.contains("split-animating") && Math.abs(col.getBoundingClientRect().width - ${JSON.stringify(pEsc.targetPx)}) <= 2 && localStorage.getItem("atom.panes") !== null; })()`)).toBe(true);
      const afterEsc = await readCol2();
      expect(afterEsc.stored, "column Escape stored target").not.toBeNull();
      expect(Math.abs(afterEsc.shown - afterEsc.stored!), `column Escape shown ${afterEsc.shown} vs kept ${afterEsc.stored}`).toBeLessThanOrEqual(2);
      expect(Math.abs(afterEsc.ariaNow - afterEsc.shown), `column Escape aria ${afterEsc.ariaNow} vs shown ${afterEsc.shown}`).toBeLessThanOrEqual(2);
    } finally {
      await restoreAnim();
    }
  }, 45_000);
});

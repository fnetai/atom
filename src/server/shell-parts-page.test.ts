// B2 point 7, UX8: guards for the standalone UI parts gallery (`try/parts.ts`), verifying:
// 1. `try/parts/` is never reachable from `src/shell/index.html` (`metafile` check).
// 2. Every visual `export function` in `src/shell/ui/*.tsx` (icons grouped under `Icons`) is
//    rendered as a drawn `[data-part]` block on the live page in Chrome.
// 3. `ActionMenu` supports `checked` (`menuitemcheckbox`, `aria-checked`), `disabled`
//    (`aria-disabled="true"`, reachable by arrow keys, click/Enter no-op), and 1-entry `sub` menus.
// 4. `UX8` checks (font sizes, touch targets, overlaps, control names, sideways scroll) pass at
//    phone (`390×844` touch) and desktop (`1280×800` fine pointer), light and dark.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SHELL_BUILD } from "./shell/files";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, resize, type Page } from "./testing/chrome";
import { startPartsServer } from "../../try/parts";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX8: CI has no Chrome to check the UI parts page with");

const ROOT = join(import.meta.dir, "..", "..");
const UI_DIR = join(ROOT, "src", "shell", "ui");

/** Functions exported from `src/shell/ui/*.tsx` that do not draw a standalone part block. */
const NON_PART_EXPORTS: Record<string, string> = {};

function exportedUiParts(): string[] {
  const parts = new Set<string>();
  for (const name of readdirSync(UI_DIR).filter(f => f.endsWith(".tsx")).sort()) {
    const text = readFileSync(join(UI_DIR, name), "utf8");
    for (const m of text.matchAll(/^export function ([A-Z][A-Za-z0-9]*)\b/gm)) {
      const fn = m[1]!;
      if (fn in NON_PART_EXPORTS) continue;
      if (fn.endsWith("Icon")) parts.add("Icons");
      else parts.add(fn);
    }
  }
  return [...parts].sort();
}

const UX8_MEASURE = (phone: boolean, touch: boolean) => `(() => {
  const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden], [inert]"); };
  const name = el => (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || el.textContent || el.getAttribute("title") || "").trim();
  const fine = !${touch} && matchMedia("(hover: hover) and (pointer: fine)").matches;
  const out = { small: [], bodySmall: [], targets: [], overlaps: [], unnamed: [], sideways: false };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode()); ) {
    const text = node.textContent.trim();
    const el = node.parentElement;
    if (!text || !el || !shown(el) || el.closest(".visually-hidden")) continue;
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (size < 13) out.small.push(text.slice(0, 30) + " " + size);
    if (el.closest(".row-title, .field-input, .empty, .field-row") && size < (${phone} ? 17 : 15)) out.bodySmall.push(text.slice(0, 30) + " " + size);
  }
  const controls = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")].filter(shown);
  const touchables = [...controls, ...[...document.querySelectorAll('[role="option"]')].filter(shown)];
  const boxes = touchables.map(el => ({ el, r: el.getBoundingClientRect() }));
  for (const { el, r } of boxes) {
    const isDense = fine && !!el.closest(".atoms-bar-actions, .explorer-bar, .atoms-list-header, .atoms-list-row, .col-row, .tree-row, .side-search, .side-place, .draft-bar, .atom-menu, .row-dots-btn, .shell-foot, .atoms-selection-bar, .bin-toast");
    const minDim = isDense ? 29.5 : 43.5;
    if (r.width < minDim || r.height < minDim) out.targets.push(name(el).slice(0, 30) + " " + Math.round(r.width) + "x" + Math.round(r.height));
    if (!name(el)) out.unnamed.push(el.outerHTML.slice(0, 60));
  }
  const reached = boxes.filter(({ el, r }) => {
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const top = document.elementFromPoint(x, y);
    return top !== null && (el === top || el.contains(top));
  });
  for (let i = 0; i < reached.length; i++) for (let j = i + 1; j < reached.length; j++) {
    const a = reached[i], b = reached[j];
    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
    if (w > 1 && h > 1) out.overlaps.push(name(a.el).slice(0, 20) + " / " + name(b.el).slice(0, 20));
  }
  out.sideways = document.documentElement.scrollWidth > innerWidth + 1;
  return out;
})()`;

let server: ReturnType<typeof Bun.serve> | undefined;
let origin = "";
let finePage: Page | undefined;

beforeAll(async () => {
  const started = await startPartsServer(0);
  server = started.server;
  origin = started.origin;
  if (chrome !== null) {
    finePage = await openChrome(chrome, { finePointer: true });
  }
}, 30_000);

afterAll(async () => {
  await finePage?.close();
  await server?.stop(true);
});

async function goHash(p: Page, hash: string): Promise<void> {
  const onOrigin = await p.evaluate<boolean>(`location.origin === ${JSON.stringify(origin)}`);
  if (!onOrigin) {
    await p.go(`${origin}/${hash}`);
  } else {
    await p.evaluate(`location.hash = ${JSON.stringify(hash)}`);
  }
}

describe("UI parts gallery (try/parts.ts)", () => {
  test("never enters the shell's Home or lazy chunk build graph", async () => {
    const built = await Bun.build({
      entrypoints: [join(ROOT, "src", "shell", "index.html")],
      ...SHELL_BUILD,
      metafile: true,
    });
    expect(built.success).toBe(true);
    const inputs = Object.keys(built.metafile!.inputs);
    expect(inputs.filter(k => k.includes("try/parts"))).toEqual([]);
  });

  if (chrome !== null) {
    test("draws every exported visual part from src/shell/ui/*.tsx on the live page", async () => {
      await finePage!.go(`${origin}/`);
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('[data-part]') !== null");
      expect(await finePage!.until(`document.querySelectorAll('.parts-block[data-part]').length >= 30`)).toBe(true);
      await nextFrames(finePage!, 2);

      const drawnParts = await finePage!.evaluate<string[]>(`(() => {
        const out = new Set();
        for (const el of document.querySelectorAll('.parts-block[data-part]')) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) out.add(el.getAttribute('data-part'));
        }
        return [...out].sort();
      })()`);
      const required = exportedUiParts();
      const missing = required.filter(p => !drawnParts.includes(p));
      expect(missing).toEqual([]);

      // Direct hash address isolates one state block cleanly.
      await goHash(finePage!, "#badge/quiet");
      expect(await finePage!.until(`document.querySelectorAll('.parts-block').length === 1 && document.querySelector('#badge\\\\/quiet') !== null`)).toBe(true);
    }, 30_000);

    test("ActionMenu supports checked menuitemcheckbox, arrow-reachable disabled item, and single-entry submenus", async () => {
      await goHash(finePage!, "#action-menu/desktop");
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('[data-part]') !== null");
      expect(await finePage!.until(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      await nextFrames(finePage!, 2);

      const state = await finePage!.evaluate<{
        subLabel: string | null;
        hiddenRole: string | null;
        hiddenChecked: string | null;
        hiddenSvg: boolean;
        datesRole: string | null;
        datesChecked: string | null;
        publishDis: string | null;
      }>(`(() => {
        const sub = document.querySelector('[data-action="sub-md"]');
        const hidden = document.querySelector('[data-action="show-hidden"]');
        const dates = document.querySelector('[data-action="show-dates"]');
        const publish = document.querySelector('[data-action="publish"]');
        return {
          subLabel: sub?.textContent?.trim() ?? null,
          hiddenRole: hidden?.getAttribute('role') ?? null,
          hiddenChecked: hidden?.getAttribute('aria-checked') ?? null,
          hiddenSvg: Boolean(hidden?.querySelector('svg')),
          datesRole: dates?.getAttribute('role') ?? null,
          datesChecked: dates?.getAttribute('aria-checked') ?? null,
          publishDis: publish?.getAttribute('aria-disabled') ?? null,
        };
      })()`);
      expect(state).toEqual({
        subLabel: "Markdown editor",
        hiddenRole: "menuitemcheckbox",
        hiddenChecked: "true",
        hiddenSvg: true,
        datesRole: "menuitemcheckbox",
        datesChecked: "false",
        publishDis: "true",
      });

      // ArrowDown walks through every item including single-entry sub, checkboxes, and aria-disabled Publish.
      const visited: string[] = [];
      for (let i = 0; i < 6; i++) {
        visited.push((await finePage!.evaluate<string | null>(`document.activeElement?.getAttribute('data-action') ?? null`)) ?? "");
        await finePage!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        await finePage!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      }
      expect(visited).toContain("sub-md");
      expect(visited).toContain("show-hidden");
      expect(visited).toContain("publish");

      // Pressing Enter / clicking disabled item keeps menu open and does not fire onSelect.
      await finePage!.evaluate(`document.querySelector('[data-action="publish"]').focus(); document.querySelector('[data-action="publish"]').click();`);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      // Single-entry submenu item fires onSelect and closes menu.
      await finePage!.evaluate(`document.querySelector('[data-action="sub-md"]').click();`);
      expect(await finePage!.until(`document.querySelector('.atom-menu') === null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-log]').textContent`)).toContain("Markdown editor");

      // Phone sheet expands single-entry sub and ignores disabled row.
      await goHash(finePage!, "#action-menu/phone");
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      await finePage!.evaluate(`document.querySelector('[data-action="publish"]').click();`);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      await finePage!.evaluate(`[...document.querySelectorAll('.atom-phone-sheet-row')].find(b => b.textContent?.includes('Other editors')).click();`);
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet [data-action="sub-md"]') !== null`)).toBe(true);
    }, 30_000);

    test("UX8 checks pass on representative states at desktop and phone, light and dark", async () => {
      const addresses = ["#button/primary", "#badge/quiet", "#key-value/rows-narrow", "#field/error", "#toggle/on", "#split/start", "#foot/stacked"];
      for (const scheme of ["light", "dark"] as const) {
        await finePage!.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await goHash(finePage!, addresses[0]!);
        await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('.parts-root') !== null");
        for (const addr of addresses) {
          await goHash(finePage!, addr);
          expect(await finePage!.until(`document.querySelectorAll('.parts-block').length === 1 && document.getElementById(${JSON.stringify(addr.slice(1))}) !== null`)).toBe(true);
          await nextFrames(finePage!, 2);
          const m = await finePage!.evaluate<any>(UX8_MEASURE(false, false));
          expect([`desktop/${scheme}/${addr}`, m]).toEqual([`desktop/${scheme}/${addr}`, { small: [], bodySmall: [], targets: [], overlaps: [], unnamed: [], sideways: false }]);
        }
      }

      const touchPage = await openChrome(chrome!);
      try {
        await touchPage.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        for (const scheme of ["light", "dark"] as const) {
          await touchPage.send("Emulation.setEmulatedMedia", {
            features: [
              { name: "hover", value: "none" },
              { name: "pointer", value: "coarse" },
              { name: "prefers-color-scheme", value: scheme },
              { name: "prefers-reduced-motion", value: "reduce" },
            ],
          });
          await goHash(touchPage, addresses[0]!);
          await resize(touchPage, { width: 390, height: 844, mobile: true }, "document.querySelector('.parts-root') !== null");
          for (const addr of addresses) {
            await goHash(touchPage, addr);
            expect(await touchPage.until(`document.querySelectorAll('.parts-block').length === 1 && document.getElementById(${JSON.stringify(addr.slice(1))}) !== null`)).toBe(true);
            await nextFrames(touchPage, 2);
            const m = await touchPage.evaluate<any>(UX8_MEASURE(true, true));
            expect([`phone/${scheme}/${addr}`, m]).toEqual([`phone/${scheme}/${addr}`, { small: [], bodySmall: [], targets: [], overlaps: [], unnamed: [], sideways: false }]);
          }
        }
      } finally {
        await touchPage.close();
      }
    }, 60_000);
  }
});

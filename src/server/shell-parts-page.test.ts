// B2 point 7, UX8: guards for the standalone UI parts gallery (`try/parts.ts`), verifying:
// 1. `try/parts/` is never reachable from `src/shell/index.html` (`metafile` check).
// 2. Every visual `export function` in `src/shell/ui/*.tsx` (icons grouped under `Icons`) is
//    rendered as a drawn `[data-part]` block on the live page in Chrome, with `Focus:` metadata.
// 3. `ActionMenu` supports `checked` (`menuitemcheckbox` desktop, `checkbox` phone, shared check
//    column across desktop items when any item is checkable), `disabled` (`aria-disabled="true"`,
//    reachable by arrow keys, real `Enter` and click no-op on desktop and phone), and 1-entry `sub`.
// 4. Shared `UX8_MEASURE` (from `testing/ux8.ts`), computed contrast, and Tab checks run over ALL
//    addresses collected from the drawn page itself, at desktop (`1280×800`) and phone (`390×844`),
//    light and dark (side-by-side pages).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SHELL_BUILD } from "./shell/files";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, resize, type Page } from "./testing/chrome";
import { UX8_CONTRAST_MEASURE, UX8_MEASURE, tabbingOnPage, type ContrastFinding, type Measured } from "./testing/ux8";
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

let server: ReturnType<typeof Bun.serve> | undefined;
let origin = "";
let finePage: Page | undefined;

async function goHash(p: Page, hash: string): Promise<void> {
  const onOrigin = await p.evaluate<boolean>(`location.origin === ${JSON.stringify(origin)}`);
  if (!onOrigin) {
    await p.go(`${origin}/${hash}`);
  } else {
    await p.evaluate(`location.hash = ${JSON.stringify(hash)}`);
  }
}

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
    test("UX8 contrast measure catches 4.4, passes 4.6, decodes color-mix(), respects opacity, lists background-image, and checks standalone SVG signs", async () => {
      await finePage!.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      await goHash(finePage!, "#badge/quiet");
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('.parts-root') !== null");
      await finePage!.evaluate(`(() => {
        const host = document.createElement("div");
        host.id = "contrast-proof-host";
        host.style.backgroundColor = "#ffffff";
        const mk = (tag, text, styles) => {
          const el = document.createElement(tag);
          if (text) el.textContent = text;
          Object.assign(el.style, styles);
          return el;
        };
        host.append(
          mk("span", "PLANTED_44", { color: "#797979", fontSize: "15px" }),
          mk("span", "PLANTED_46", { color: "#757575", fontSize: "15px" }),
          mk("span", "PLANTED_MIX", { color: "color-mix(in srgb, #000000 35%, #ffffff)", fontSize: "15px" }),
          mk("span", "PLANTED_OP", { color: "#000000", opacity: "0.3", fontSize: "15px" }),
        );
        const imgBox = mk("div", "", { backgroundImage: "linear-gradient(#ffffff, #eeeeee)" });
        imgBox.append(mk("span", "PLANTED_IMG", { color: "#000000", fontSize: "15px" }));
        host.append(imgBox);
        const btn = mk("button", "", { backgroundColor: "#ffffff", border: "0" });
        btn.type = "button";
        btn.setAttribute("aria-label", "planted-svg");
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("width", "16");
        svg.setAttribute("height", "16");
        svg.style.color = "#b0b0b0";
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", "M0 0h16v16H0z");
        svg.append(path);
        btn.append(svg);
        host.append(btn);
        document.body.append(host);
      })()`);
      try {
        const found = await finePage!.evaluate<ContrastFinding[]>(UX8_CONTRAST_MEASURE);
        const byText = (s: string) => found.find(f => f.text === s);
        const dbg = JSON.stringify(found);
        expect(byText("PLANTED_44"), dbg).toBeDefined();
        expect(byText("PLANTED_46"), dbg).toBeUndefined();
        expect(byText("PLANTED_MIX"), dbg).toBeDefined();
        expect(byText("PLANTED_MIX")!.ratio, dbg).toBeGreaterThan(1);
        expect(byText("PLANTED_OP"), dbg).toBeDefined();
        expect(byText("PLANTED_IMG")?.bg, dbg).toBe("background-image");
        expect(byText("svg:planted-svg"), dbg).toBeDefined();
        expect(byText("svg:planted-svg")!.min, dbg).toBe(3);
      } finally {
        await finePage!.evaluate(`document.getElementById("contrast-proof-host")?.remove()`);
      }
    }, 30_000);

    test("draws every exported visual part from src/shell/ui/*.tsx with Focus status on the live page", async () => {
      await finePage!.go(`${origin}/`);
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('[data-part]') !== null");
      expect(await finePage!.until(`document.querySelectorAll('.parts-block[data-part]').length >= 30`)).toBe(true);
      await nextFrames(finePage!, 2);

      const info = await finePage!.evaluate<{ drawn: string[]; badFocus: string[]; navCount: number }>(`(() => {
        const out = new Set();
        const badFocus = [];
        for (const el of document.querySelectorAll('.parts-block[data-part]')) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) out.add(el.getAttribute('data-part'));
          const f = el.getAttribute('data-focus');
          if (f !== 'yes' && f !== 'not yet' && f !== 'does not apply') badFocus.push(el.id + ':' + f);
        }
        return { drawn: [...out].sort(), badFocus, navCount: document.querySelectorAll('.parts-nav-link').length };
      })()`);
      const required = exportedUiParts();
      const missing = required.filter(p => !info.drawn.includes(p));
      expect(missing).toEqual([]);
      expect(info.badFocus).toEqual([]);
      expect(info.navCount).toBeGreaterThanOrEqual(40);

      // Direct hash address isolates one state block cleanly.
      await goHash(finePage!, "#badge/quiet");
      expect(await finePage!.until(`document.querySelectorAll('.parts-block').length === 1 && document.getElementById("badge/quiet") !== null`)).toBe(true);
    }, 30_000);

    test("ActionMenu: checked roles, aligned check column, arrow-reachable disabled item with real Enter, and single-entry submenus", async () => {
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
        labelLefts: number[];
      }>(`(() => {
        const sub = document.querySelector('[data-action="sub-md"]');
        const hidden = document.querySelector('[data-action="show-hidden"]');
        const dates = document.querySelector('[data-action="show-dates"]');
        const publish = document.querySelector('[data-action="publish"]');
        const labelLefts = [...document.querySelectorAll('.atom-menu-item:not(.sub) .atom-menu-label')].map(el => Math.round(el.getBoundingClientRect().left));
        return {
          subLabel: sub?.textContent?.trim() ?? null,
          hiddenRole: hidden?.getAttribute('role') ?? null,
          hiddenChecked: hidden?.getAttribute('aria-checked') ?? null,
          hiddenSvg: Boolean(hidden?.querySelector('svg')),
          datesRole: dates?.getAttribute('role') ?? null,
          datesChecked: dates?.getAttribute('aria-checked') ?? null,
          publishDis: publish?.getAttribute('aria-disabled') ?? null,
          labelLefts,
        };
      })()`);
      expect(state.subLabel).toBe("Markdown editor");
      expect(state.hiddenRole).toBe("menuitemcheckbox");
      expect(state.hiddenChecked).toBe("true");
      expect(state.hiddenSvg).toBe(true);
      expect(state.datesRole).toBe("menuitemcheckbox");
      expect(state.datesChecked).toBe("false");
      expect(state.publishDis).toBe("true");
      // Every top-level item label shares one left edge when any item in the menu can be ticked.
      expect(Math.max(...state.labelLefts) - Math.min(...state.labelLefts)).toBeLessThanOrEqual(1);

      // Menu with no checkable items omits the check column entirely.
      await goHash(finePage!, "#action-menu/no-checks");
      expect(await finePage!.until(`document.querySelector('.atom-menu') !== null && document.querySelector('[data-action="rename"]') !== null`)).toBe(true);
      expect(await finePage!.evaluate<number>(`document.querySelectorAll('.atom-menu-check').length`)).toBe(0);

      // Back to desktop checked menu: ArrowDown walks through every item including sub, checkboxes, and disabled Publish.
      await goHash(finePage!, "#action-menu/desktop");
      expect(await finePage!.until(`document.querySelector('.atom-menu [data-action="publish"]') !== null`)).toBe(true);
      const visited: string[] = [];
      for (let i = 0; i < 6; i++) {
        visited.push((await finePage!.evaluate<string | null>(`document.activeElement?.getAttribute('data-action') ?? null`)) ?? "");
        await finePage!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        await finePage!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      }
      expect(visited).toContain("sub-md");
      expect(visited).toContain("show-hidden");
      expect(visited).toContain("publish");

      // Real Enter AND click on disabled item keep menu open and never fire onSelect.
      await finePage!.evaluate(`document.querySelector('[data-action="publish"]').focus();`);
      await finePage!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await finePage!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      await finePage!.evaluate(`document.querySelector('[data-action="publish"]').click();`);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      // Single-entry submenu item fires onSelect and closes menu.
      await finePage!.evaluate(`document.querySelector('[data-action="sub-md"]').click();`);
      expect(await finePage!.until(`document.querySelector('.atom-menu') === null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-log]').textContent`)).toContain("Markdown editor");

      // Phone sheet uses role="checkbox" (never menuitemcheckbox inside dialog), expands 1-entry sub, and ignores disabled row.
      await goHash(finePage!, "#action-menu/phone");
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      const phoneRoles = await finePage!.evaluate<{ hiddenRole: string | null; hiddenChecked: string | null; publishDis: string | null; badMenuItemRoles: number }>(`(() => ({
        hiddenRole: document.querySelector('.atom-phone-sheet [data-action="show-hidden"]')?.getAttribute('role') ?? null,
        hiddenChecked: document.querySelector('.atom-phone-sheet [data-action="show-hidden"]')?.getAttribute('aria-checked') ?? null,
        publishDis: document.querySelector('.atom-phone-sheet [data-action="publish"]')?.getAttribute('aria-disabled') ?? null,
        badMenuItemRoles: document.querySelectorAll('.atom-phone-sheet [role="menuitemcheckbox"], .atom-phone-sheet [role="menuitem"]').length,
      }))()`);
      expect(phoneRoles).toEqual({
        hiddenRole: "checkbox",
        hiddenChecked: "true",
        publishDis: "true",
        badMenuItemRoles: 0,
      });
      await finePage!.evaluate(`document.querySelector('.atom-phone-sheet [data-action="publish"]').click();`);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");
      await finePage!.evaluate(`[...document.querySelectorAll('.atom-phone-sheet-row')].find(b => b.textContent?.includes('Other editors')).click();`);
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet [data-action="sub-md"]') !== null`)).toBe(true);
    }, 30_000);

    test("UX8, contrast, and Tab audit over ALL drawn-page addresses (desktop & phone, light & dark)", async () => {
      await finePage!.go(`${origin}/`);
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('.parts-nav-link') !== null");
      const allAddresses = await finePage!.evaluate<string[]>(`[...document.querySelectorAll('.parts-nav-link')].map(a => a.getAttribute('href'))`);
      expect(allAddresses.length).toBeGreaterThanOrEqual(40);

      // Audit states in parallel light/dark pages so all ~60 states x 2 widths x 2 schemes finish quickly.
      const runMode = async (mode: "desktop" | "phone", scheme: "light" | "dark", p: Page) => {
        const isPhone = mode === "phone";
        await p.send("Emulation.setTouchEmulationEnabled", isPhone ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
        await p.send("Emulation.setEmulatedMedia", {
          features: [
            ...(isPhone ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }] : []),
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await goHash(p, allAddresses[0]!);
        await resize(p, { width: isPhone ? 390 : 1280, height: isPhone ? 844 : 800, mobile: isPhone }, "document.querySelector('.parts-root') !== null");

        const findings: Record<string, unknown> = {};
        const contrastFindings: Record<string, ContrastFinding[]> = {};
        for (const addr of allAddresses) {
          await goHash(p, addr);
          const id = addr.slice(1);
          await p.until(`document.querySelectorAll('.parts-block').length === 1 && document.getElementById(${JSON.stringify(id)}) !== null`);
          await nextFrames(p, 1);
          const m = await p.evaluate<Measured>(UX8_MEASURE(isPhone, isPhone));
          const c = await p.evaluate<ContrastFinding[]>(UX8_CONTRAST_MEASURE);
          const tab = await tabbingOnPage(p, m.controls);
          const issues: Record<string, unknown> = {};
          if (m.small.length) issues.small = m.small;
          if (m.bodySmall.length) issues.bodySmall = m.bodySmall;
          if (m.targets.length) issues.targets = m.targets;
          if (m.overlaps.length) issues.overlaps = m.overlaps;
          if (m.unnamed.length) issues.unnamed = m.unnamed;
          if (m.buttonOverflow.length) issues.buttonOverflow = m.buttonOverflow;
          if (m.sideways) issues.sideways = true;
          if (tab.missed.length) issues.tabMissed = tab.missed;
          if (tab.unshown.length) issues.tabUnshown = tab.unshown;
          if (Object.keys(issues).length > 0) findings[addr] = issues;
          if (c.length > 0) contrastFindings[addr] = c;
        }
        return { mode, scheme, findings, contrastFindings };
      };

      const dDark = await openChrome(chrome!, { finePointer: true });
      const pLight = await openChrome(chrome!);
      const pDark = await openChrome(chrome!);
      try {
        const results = await Promise.all([
          runMode("desktop", "light", finePage!),
          runMode("desktop", "dark", dDark),
          runMode("phone", "light", pLight),
          runMode("phone", "dark", pDark),
        ]);
/**
 * Explicit, reasoned UX8 exceptions for states whose intentional browser/desktop behavior differs
 * from the general `shell-people.test.ts` page check (keeping `UX8_MEASURE` unmodified).
 * Any unexpected finding on these or any other address still fails immediately.
 */
const EXPECTED_FINE_DENSE_TARGETS = new Set([
  "#action-menu/desktop",
  "#action-menu/no-checks",
  "#more-button/variants",
  "#selection-bar/desktop",
  "#selection-bar/phone",
  "#foot/stacked",
  "#undo-toast/default",
]);
const EXPECTED_TAB_TRAPPED_OR_ARROW = new Set([
  "#action-menu/desktop", // Arrow keys walk menu items; Tab closes popover
  "#action-menu/no-checks", // Arrow keys walk menu items; Tab closes popover
  "#action-menu/phone", // Modal <dialog> makes background trigger/links inert
  "#sheet/default", // Modal <dialog> makes background trigger/links inert
  "#sheet/danger", // Modal <dialog> makes background trigger/links inert
  "#radio-group/default", // Native radio group exposes one Tab stop (Arrow keys switch radios)
  "#radio-group/optional-error", // Native radio group exposes one Tab stop (Arrow keys switch radios)
]);

const summary = results
  .map(r => {
    const unexpectedUx8: Record<string, unknown> = {};
    for (const [addr, rawIssues] of Object.entries(r.findings)) {
      const issues = { ...(rawIssues as Record<string, unknown>) };
      if (r.mode === "desktop" && EXPECTED_FINE_DENSE_TARGETS.has(addr) && Array.isArray(issues.targets)) {
        // Fine-pointer desktop intentionally uses 30 px (--row-tree) / 32 px (--toolbar-control) heights.
        const badTargets = (issues.targets as string[]).filter(t => {
          const m = t.match(/(\d+)x(\d+)$/);
          return !m || Number(m[1]) < 29 || Number(m[2]) < 29;
        });
        if (badTargets.length === 0) delete issues.targets;
        else issues.targets = badTargets;
      }
      if (EXPECTED_TAB_TRAPPED_OR_ARROW.has(addr) && Array.isArray(issues.tabMissed)) {
        delete issues.tabMissed;
      }
      if (Object.keys(issues).length > 0) unexpectedUx8[addr] = issues;
    }
    return { mode: r.mode, scheme: r.scheme, ux8: unexpectedUx8, contrast: r.contrastFindings };
  })
  .filter(r => Object.keys(r.ux8).length > 0 || Object.keys(r.contrast).length > 0);
expect(summary).toEqual([]);
      } finally {
        await Promise.all([dDark.close(), pLight.close(), pDark.close()]);
      }
    }, 120_000);
  }
});

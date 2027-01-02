// UX4, UX7, UX8: guards for the standalone UI parts gallery (`try/parts.ts`), verifying:
// 1. `try/parts/` is never reachable from `src/shell/index.html` (`metafile` check).
// 2. Every visual `export function` and `export const` component in `src/shell/ui/*.tsx` (and every
//    icon by name) is rendered on the live page in Chrome, with `Supports Focus:` metadata.
// 3. `ActionMenu` supports `checked` (`menuitemcheckbox` desktop, `checkbox` phone, shared check
//    column across desktop items when any item is checkable), `disabled` (`aria-disabled="true"`,
//    reachable by arrow keys, real `Enter` with `text: "\r"` and click no-op on desktop and phone),
//    and single-entry `sub` (including checked and disabled entries inside `sub`).
// 4. Shared `UX8_MEASURE` (from `testing/ux8.ts`), computed contrast (including inputs, placeholders,
//    and ancestor opacity over opaque grounds), page error checks, and exact per-control Tab checks
//    run over ALL addresses collected from the drawn page itself, at desktop (`1280×800`) and phone
//    (`390×844`), light and dark (two Chromes at a time).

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

/** Components/icons exported from `src/shell/ui/*.tsx` that do not draw a standalone part block. */
const NON_PART_EXPORTS: Record<string, string> = {};

function exportedUiParts(): { parts: string[]; icons: string[] } {
  const parts = new Set<string>();
  const icons = new Set<string>();
  for (const name of readdirSync(UI_DIR).filter(f => f.endsWith(".tsx")).sort()) {
    const text = readFileSync(join(UI_DIR, name), "utf8");
    for (const m of text.matchAll(/^export (?:function|const) ([A-Z][A-Za-z0-9]*)\b/gm)) {
      const sym = m[1]!;
      // Skip ALL_CAPS constants; match component names containing at least one lowercase letter.
      if (!/[a-z]/.test(sym) || sym in NON_PART_EXPORTS) continue;
      if (sym.endsWith("Icon")) icons.add(sym);
      else parts.add(sym);
    }
  }
  return { parts: [...parts].sort(), icons: [...icons].sort() };
}

let server: ReturnType<typeof Bun.serve> | undefined;
let origin = "";
let finePage: Page | undefined;

async function installErrorRecorder(p: Page): Promise<void> {
  await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__partsErrors = [];
      window.addEventListener("error", e => window.__partsErrors.push(String(e.message || e.error || "error")));
      window.addEventListener("unhandledrejection", e => window.__partsErrors.push(String(e.reason || "unhandledrejection")));
    })();`,
  });
}

async function goHash(p: Page, hash: string): Promise<void> {
  const onOrigin = await p.evaluate<boolean>(`location.origin === ${JSON.stringify(origin)}`);
  if (!onOrigin) {
    await p.go(`${origin}/${hash}`);
  } else {
    await p.evaluate(`location.hash = ${JSON.stringify(hash)}`);
  }
}

async function realEnter(p: Page): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}

beforeAll(async () => {
  const started = await startPartsServer(0);
  server = started.server;
  origin = started.origin;
  if (chrome === null) return;
  finePage = await openChrome(chrome, { finePointer: true });
  await installErrorRecorder(finePage);
}, 60_000);

afterAll(async () => {
  await finePage?.close();
  await server?.stop(true);
});

describe("UI parts gallery (try/parts.ts)", () => {
  test("UX7: never enters the shell's Home or lazy chunk build graph", async () => {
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
    test("UX8 contrast measure catches 4.4, passes 4.6, decodes color-mix(), respects group opacity over opaque child, checks inputs/placeholders, lists background-image, and checks standalone SVG signs", async () => {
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
        const groupOp = mk("div", "", { opacity: "0.3" });
        const opaqueChild = mk("div", "", { backgroundColor: "#ffffff" });
        opaqueChild.append(mk("span", "PLANTED_GROUP_OP", { color: "#000000", fontSize: "15px" }));
        groupOp.append(opaqueChild);

        const wobOp = mk("div", "", { opacity: "0.5" });
        const blackChild = mk("div", "", { backgroundColor: "#000000" });
        blackChild.append(mk("span", "PLANTED_WOB_OP", { color: "#ffffff", fontSize: "15px" }));
        wobOp.append(blackChild);

        const inpVal = mk("input", "", { color: "#aaaaaa", backgroundColor: "#ffffff", fontSize: "15px" });
        inpVal.type = "text";
        inpVal.value = "PLANTED_VAL";

        const inpPh = mk("input", "", { color: "#000000", backgroundColor: "#b8b8b8", fontSize: "15px" });
        inpPh.type = "text";
        inpPh.placeholder = "PLANTED_PH";

        const disabledRow = mk("div", "", { backgroundColor: "#ffffff" });
        disabledRow.setAttribute("aria-disabled", "true");
        const disabledHint = mk("span", "PLANTED_DIS_HINT", { color: "#aaaaaa", fontSize: "15px" });
        disabledHint.className = "atom-menu-hint";
        disabledRow.append(disabledHint);
        host.append(
          mk("span", "PLANTED_44", { color: "#797979", fontSize: "15px" }),
          mk("span", "PLANTED_46", { color: "#757575", fontSize: "15px" }),
          mk("span", "PLANTED_MIX", { color: "color-mix(in srgb, #000000 35%, #ffffff)", fontSize: "15px" }),
          mk("span", "PLANTED_OP", { color: "#000000", opacity: "0.3", fontSize: "15px" }),
          groupOp,
          wobOp,
          inpVal,
          inpPh,
          disabledRow,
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
        expect(byText("PLANTED_GROUP_OP"), dbg).toBeDefined();
        expect(byText("PLANTED_WOB_OP"), dbg).toBeDefined();
        expect(byText("PLANTED_WOB_OP")!.ratio, dbg).toBeLessThan(4.5);
        expect(byText("value:PLANTED_VAL"), dbg).toBeDefined();
        expect(byText("placeholder:PLANTED_PH"), dbg).toBeDefined();
        expect(byText("PLANTED_IMG")?.bg, dbg).toBe("background-image");
        expect(byText("svg:planted-svg"), dbg).toBeDefined();
        expect(byText("svg:planted-svg")!.min, dbg).toBe(3);
        expect(byText("PLANTED_DIS_HINT"), dbg).toBeDefined();
      } finally {
        await finePage!.evaluate(`document.getElementById("contrast-proof-host")?.remove();`);
      }
    }, 30_000);

    test("UX7: draws every exported visual part and icon by name from src/shell/ui/*.tsx with Focus status on the live page", async () => {
      await finePage!.go(`${origin}/`);
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('[data-part]') !== null");
      expect(await finePage!.until(`document.querySelectorAll('.parts-block[data-part]').length >= 30`)).toBe(true);
      await nextFrames(finePage!, 2);

      const info = await finePage!.evaluate<{
        drawn: string[];
        iconLabels: string[];
        badFocus: string[];
        navCount: number;
        cardCount: number;
        stateLinkCount: number;
        emptyBlocks: string[];
        focusSummary: string | null;
        activeIsDoor: boolean;
        errors: string[];
      }>(`(() => {
        const out = new Set();
        const badFocus = [];
        for (const card of document.querySelectorAll('.parts-card[data-part-card]')) {
          const sf = card.getAttribute('data-supports-focus');
          if (sf !== 'yes' && sf !== 'not yet' && sf !== 'does not apply') badFocus.push('card:' + card.getAttribute('data-part-card') + ':' + sf);
        }
        const emptyBlocks = [];
        for (const el of document.querySelectorAll('.parts-block[data-part]')) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) out.add(el.getAttribute('data-part'));
          const sf = el.getAttribute('data-supports-focus');
          if (sf !== 'yes' && sf !== 'not yet' && sf !== 'does not apply') badFocus.push(el.id + ':' + sf);
          const content = [...el.children].filter(ch => !ch.classList.contains('parts-block-head'));
          const hasVisible = content.some(ch => {
            const cr = ch.getBoundingClientRect();
            return cr.width > 0 && cr.height > 0;
          });
          if (!hasVisible) emptyBlocks.push(el.id);
        }
        const iconLabels = [...(document.getElementById("icons/all")?.querySelectorAll('.parts-icon-cell') ?? [])]
          .filter(el => el.querySelector('svg') !== null)
          .map(el => (el.textContent || '').trim().split(/\\s+/)[0] || '');
        return {
          drawn: [...out].sort(),
          iconLabels,
          badFocus,
          navCount: document.querySelectorAll('.parts-nav-link').length,
          cardCount: document.querySelectorAll('.parts-card').length,
          stateLinkCount: document.querySelectorAll('[data-state-link]').length,
          emptyBlocks,
          focusSummary: document.querySelector('[data-supports-focus-summary]')?.textContent?.trim() ?? null,
          activeIsDoor: document.activeElement?.classList?.contains('door-title') ?? false,
          errors: window.__partsErrors ?? [],
        };
      })()`);
      expect(info.errors).toEqual([]);
      const required = exportedUiParts();
      const missingParts = required.parts.filter(p => !info.drawn.includes(p));
      const missingIcons = required.icons.filter(i => !info.iconLabels.includes(i));
      expect(missingParts).toEqual([]);
      expect(missingIcons).toEqual([]);
      expect(info.badFocus).toEqual([]);
      expect(info.emptyBlocks).toEqual([]);
      // One jump link and one card per part, strictly fewer than the state links inside them.
      expect(info.navCount).toBe(info.cardCount);
      expect(info.navCount).toBeGreaterThanOrEqual(35);
      expect(info.stateLinkCount).toBeGreaterThan(info.navCount);
      expect(info.focusSummary).toMatch(/^Supports Focus: \d+ yes · \d+ not yet$/);
      // Door never steals focus or changes the document title on the overview page.
      expect(info.activeIsDoor).toBe(false);
      expect(await finePage!.evaluate<string>(`document.title`)).not.toBe("Sign in – avioos");

      // Returning from a part/state with a real wheel scroll, mouse click, and history Back restores the scroll position.
      await finePage!.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: 400, deltaX: 0, deltaY: 600 });
      expect(await finePage!.until(`window.scrollY > 200`)).toBe(true);
      await finePage!.evaluate(`new Promise(resolve => {
        let last = window.scrollY;
        let same = 0;
        const tick = () => {
          const cur = window.scrollY;
          if (cur === last) {
            if (++same >= 3) return resolve();
          } else {
            last = cur;
            same = 0;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })`);
      const beforeClick = await finePage!.evaluate<{ scrollY: number; targetHref: string; x: number; y: number }>(`(() => {
        const links = [...document.querySelectorAll('[data-state-link]')];
        const link = links.find(a => {
          const r = a.getBoundingClientRect();
          return r.top >= 40 && r.bottom <= window.innerHeight - 40 && r.width > 0 && r.height > 0;
        });
        if (!link) throw new Error("No visible state link after wheel scroll");
        const r = link.getBoundingClientRect();
        return { scrollY: window.scrollY, targetHref: link.getAttribute('href'), x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      // mouse-at: the page has come to rest just above
      await finePage!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: beforeClick.x, y: beforeClick.y, button: "left", buttons: 1, clickCount: 1 });
      await finePage!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: beforeClick.x, y: beforeClick.y, button: "left", buttons: 0, clickCount: 1 });
      expect(await finePage!.until(`document.querySelectorAll('.parts-block').length === 1 && location.hash === ${JSON.stringify(beforeClick.targetHref)}`)).toBe(true);
      await nextFrames(finePage!, 2);
      await finePage!.evaluate(`history.back()`);
      expect(await finePage!.until(`document.querySelectorAll('.parts-card').length === ${info.cardCount}`)).toBe(true);
      await nextFrames(finePage!, 2);
      const restoredScroll = await finePage!.evaluate<number>(`window.scrollY`);
      expect(Math.abs(restoredScroll - beforeClick.scrollY), `expected Back scroll ${beforeClick.scrollY}, got ${restoredScroll}`).toBeLessThanOrEqual(2);

      // Door takes focus and sets document.title when opened at its own address (using its default autoFocus = true).
      await goHash(finePage!, "#door/default");
      expect(await finePage!.until(`document.querySelector('.door-title') !== null`)).toBe(true);
      expect(await finePage!.until(`document.activeElement?.classList?.contains('door-title') ?? false`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.title`)).toBe("Sign in – avioos");

      // Stuck SplitHandle sets aria-disabled="true" when restMin leaves no room to resize.
      await goHash(finePage!, "#split-handle/stuck");
      expect(await finePage!.until(`document.querySelector('[data-split-name="parts-standalone-stuck"]') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string | null>(`document.querySelector('[data-split-name="parts-standalone-stuck"]')?.getAttribute('aria-disabled') ?? null`)).toBe("true");

      // Small avatar shows one whole grapheme (short clusters preserved, zalgo/ZWJ/ligatures bounded) inside a clipped 24 px circle.
      await goHash(finePage!, "#avatar/small");
      expect(await finePage!.until(`document.querySelectorAll('.avatar.small').length === 5`)).toBe(true);
      expect(
        await finePage!.evaluate<Array<{ text: string; w: number; overflow: string }>>(
          `[...document.querySelectorAll('.avatar.small')].map(el => ({ text: el.textContent ?? '', w: Math.round(el.getBoundingClientRect().width), overflow: getComputedStyle(el).overflow }))`,
        ),
      ).toEqual([
        { text: "G", w: 24, overflow: "hidden" },
        { text: "E\u0301", w: 24, overflow: "hidden" },
        { text: "A", w: 24, overflow: "hidden" },
        { text: "👨", w: 24, overflow: "hidden" },
        { text: "F", w: 24, overflow: "hidden" },
      ]);

      // Unknown address says "No such part" with the link back to all parts.
      await goHash(finePage!, "#no-such-widget");
      expect(await finePage!.until(`document.querySelector('.parts-missing') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('.parts-missing')?.textContent?.trim() ?? ''`)).toContain("No such part");
      expect(await finePage!.evaluate<string | null>(`document.querySelector('.parts-back')?.getAttribute('href') ?? null`)).toBe("#");
    }, 30_000);

    test("UX4: ActionMenu checked roles, aligned check column, arrow-reachable disabled items (top-level and submenu) with real Enter, and single/multi submenus", async () => {
      await goHash(finePage!, "#action-menu/desktop");
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('[data-part]') !== null");
      expect(await finePage!.until(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      await nextFrames(finePage!, 2);

      const state = await finePage!.evaluate<{
        subLabel: string | null;
        subWrapRole: string | null;
        subWrapChecked: string | null;
        subWrapSvg: boolean;
        subLockedDis: string | null;
        hiddenRole: string | null;
        hiddenChecked: string | null;
        hiddenSvg: boolean;
        datesRole: string | null;
        datesChecked: string | null;
        publishDis: string | null;
        labelLefts: number[];
        headingLeft: number | null;
        subLefts: number[];
        groupEditorsHasMd: boolean;
        groupMoreHasEntries: boolean;
      }>(`(() => {
        const sub = document.querySelector('[data-action="sub-md"]');
        const subWrap = document.querySelector('[data-action="sub-wrap"]');
        const subLocked = document.querySelector('[data-action="sub-locked"]');
        const hidden = document.querySelector('[data-action="show-hidden"]');
        const dates = document.querySelector('[data-action="show-dates"]');
        const publish = document.querySelector('[data-action="publish"]');
        const labelLefts = [...document.querySelectorAll('.atom-menu-item:not(.sub) .atom-menu-label')].map(el => Math.round(el.getBoundingClientRect().left));
        const headingLabel = document.querySelector('.atom-menu-heading .atom-menu-label');
        const headingLeft = headingLabel ? Math.round(headingLabel.getBoundingClientRect().left) : null;
        const subLefts = [...document.querySelectorAll('.atom-menu-item.sub .atom-menu-label')].map(el => Math.round(el.getBoundingClientRect().left));
        const groupEditors = document.querySelector('[role="group"][aria-label="Other editors"]');
        const groupMore = document.querySelector('[role="group"][aria-label="More options"]');
        return {
          subLabel: sub?.textContent?.trim() ?? null,
          subWrapRole: subWrap?.getAttribute('role') ?? null,
          subWrapChecked: subWrap?.getAttribute('aria-checked') ?? null,
          subWrapSvg: Boolean(subWrap?.querySelector('svg')),
          subLockedDis: subLocked?.getAttribute('aria-disabled') ?? null,
          hiddenRole: hidden?.getAttribute('role') ?? null,
          hiddenChecked: hidden?.getAttribute('aria-checked') ?? null,
          hiddenSvg: Boolean(hidden?.querySelector('svg')),
          datesRole: dates?.getAttribute('role') ?? null,
          datesChecked: dates?.getAttribute('aria-checked') ?? null,
          publishDis: publish?.getAttribute('aria-disabled') ?? null,
          labelLefts,
          headingLeft,
          subLefts,
          groupEditorsHasMd: Boolean(groupEditors?.contains(sub ?? null)),
          groupMoreHasEntries: Boolean(groupMore?.contains(subWrap ?? null) && groupMore?.contains(subLocked ?? null)),
        };
      })()`);
      expect(state.subLabel).toBe("Markdown editor");
      expect(state.subWrapRole).toBe("menuitemcheckbox");
      expect(state.subWrapChecked).toBe("true");
      expect(state.subWrapSvg).toBe(true);
      expect(state.subLockedDis).toBe("true");
      expect(state.hiddenRole).toBe("menuitemcheckbox");
      expect(state.hiddenChecked).toBe("true");
      expect(state.hiddenSvg).toBe(true);
      expect(state.datesRole).toBe("menuitemcheckbox");
      expect(state.datesChecked).toBe("false");
      expect(state.publishDis).toBe("true");
      // Every top-level item label shares one left edge when any item in the menu can be ticked.
      expect(Math.max(...state.labelLefts) - Math.min(...state.labelLefts)).toBeLessThanOrEqual(1);
      // Submenu heading aligns with top-level labels, and submenu item labels sit indented to the right.
      expect(state.headingLeft).not.toBeNull();
      expect(Math.abs(state.headingLeft! - state.labelLefts[0]!)).toBeLessThanOrEqual(1);
      for (const sl of state.subLefts) expect(sl).toBeGreaterThan(state.headingLeft!);
      // Submenu entries live inside a labeled role="group".
      expect(state.groupEditorsHasMd).toBe(true);
      expect(state.groupMoreHasEntries).toBe(true);

      // Disabled item hints are drawn and pass shared UX8 contrast in both light and dark on desktop.
      for (const scheme of ["light", "dark"] as const) {
        await finePage!.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await nextFrames(finePage!, 2);
        const hints = await finePage!.evaluate<Array<{ action: string | null; text: string; width: number; height: number; opacity: string }>>(
          `[...document.querySelectorAll('[aria-disabled="true"] .atom-menu-hint')].map(el => { const r = el.getBoundingClientRect(); return { action: el.closest('[data-action]')?.getAttribute('data-action') ?? null, text: (el.textContent || '').trim(), width: Math.round(r.width), height: Math.round(r.height), opacity: getComputedStyle(el).opacity }; })`,
        );
        expect(hints.length, `desktop/${scheme} disabled hints`).toBe(2);
        for (const h of hints) {
          expect(h.width, `desktop/${scheme} ${h.action}`).toBeGreaterThan(0);
          expect(h.height, `desktop/${scheme} ${h.action}`).toBeGreaterThan(0);
          expect(h.opacity, `desktop/${scheme} ${h.action} opacity`).toBe("1");
        }
        expect(await finePage!.evaluate<ContrastFinding[]>(UX8_CONTRAST_MEASURE), `desktop/${scheme} UX8 contrast`).toEqual([]);
      }
      await finePage!.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });

      // Menu with no checkable items omits the check column entirely.
      await goHash(finePage!, "#action-menu/no-checks");
      expect(await finePage!.until(`document.querySelector('.atom-menu') !== null && document.querySelector('[data-action="rename"]') !== null`)).toBe(true);
      expect(await finePage!.evaluate<number>(`document.querySelectorAll('.atom-menu-check').length`)).toBe(0);

      // Back to desktop checked menu: ArrowDown walks through every item including sub, checkboxes, and disabled entries.
      await goHash(finePage!, "#action-menu/desktop");
      expect(await finePage!.until(`document.querySelector('.atom-menu [data-action="publish"]') !== null && document.activeElement?.closest('.atom-menu') !== null`)).toBe(true);
      const visited: string[] = [];
      for (let i = 0; i < 10; i++) {
        visited.push((await finePage!.evaluate<string | null>(`document.activeElement?.getAttribute('data-action') ?? null`)) ?? "");
        await finePage!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        await finePage!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      }
      expect(visited).toContain("sub-md");
      expect(visited).toContain("sub-wrap");
      expect(visited).toContain("sub-locked");
      expect(visited).toContain("show-hidden");
      expect(visited).toContain("publish");

      // Real Enter (with text: "\r") AND click on top-level disabled item keep menu open and never fire onSelect.
      await finePage!.evaluate(`document.querySelector('[data-action="publish"]').focus();`);
      await realEnter(finePage!);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      await finePage!.evaluate(`document.querySelector('[data-action="publish"]').click();`);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      // Real Enter AND click on disabled submenu item keep menu open and never fire onSelect.
      await finePage!.evaluate(`document.querySelector('[data-action="sub-locked"]').focus();`);
      await realEnter(finePage!);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      await finePage!.evaluate(`document.querySelector('[data-action="sub-locked"]').click();`);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-menu') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      // Prove real Enter DOES activate an enabled submenu item and closes the menu.
      await finePage!.evaluate(`document.querySelector('[data-action="sub-md"]').focus();`);
      await realEnter(finePage!);
      expect(await finePage!.until(`document.querySelector('.atom-menu') === null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-log]').textContent`)).toContain("Markdown editor");

      // Phone sheet uses role="checkbox" (never menuitemcheckbox inside dialog), expands sub with checked & disabled entries, and ignores both disabled rows.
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
      await finePage!.evaluate(`document.querySelector('.atom-phone-sheet [data-action="publish"]').focus();`);
      await realEnter(finePage!);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      await finePage!.evaluate(`document.querySelector('.atom-phone-sheet [data-action="publish"]').click();`);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      await finePage!.evaluate(`[...document.querySelectorAll('.atom-phone-sheet-row')].find(b => b.textContent?.includes('Other editors')).click();`);
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet [data-action="sub-md"]') !== null`)).toBe(true);
      await finePage!.evaluate(`[...document.querySelectorAll('.atom-phone-sheet-row')].find(b => b.textContent?.includes('More options')).click();`);
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet [data-action="sub-wrap"]') !== null && document.querySelector('.atom-phone-sheet [data-action="sub-locked"]') !== null`)).toBe(true);
      const phoneSubRoles = await finePage!.evaluate<{ wrapRole: string | null; wrapChecked: string | null; wrapSvg: boolean; lockedDis: string | null; badMenuItemRoles: number }>(`(() => ({
        wrapRole: document.querySelector('.atom-phone-sheet [data-action="sub-wrap"]')?.getAttribute('role') ?? null,
        wrapChecked: document.querySelector('.atom-phone-sheet [data-action="sub-wrap"]')?.getAttribute('aria-checked') ?? null,
        wrapSvg: Boolean(document.querySelector('.atom-phone-sheet [data-action="sub-wrap"] svg')),
        lockedDis: document.querySelector('.atom-phone-sheet [data-action="sub-locked"]')?.getAttribute('aria-disabled') ?? null,
        badMenuItemRoles: document.querySelectorAll('.atom-phone-sheet [role="menuitemcheckbox"], .atom-phone-sheet [role="menuitem"]').length,
      }))()`);
      expect(phoneSubRoles).toEqual({
        wrapRole: "checkbox",
        wrapChecked: "true",
        wrapSvg: true,
        lockedDis: "true",
        badMenuItemRoles: 0,
      });
      // Disabled hints are drawn on phone (both top-level and submenu) and pass shared UX8 contrast in light and dark.
      for (const scheme of ["light", "dark"] as const) {
        await finePage!.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await nextFrames(finePage!, 2);
        const phoneHints = await finePage!.evaluate<Array<{ action: string | null; text: string; width: number; height: number; opacity: string }>>(
          `[...document.querySelectorAll('[aria-disabled="true"] .atom-menu-hint')].map(el => { const r = el.getBoundingClientRect(); return { action: el.closest('[data-action]')?.getAttribute('data-action') ?? null, text: (el.textContent || '').trim(), width: Math.round(r.width), height: Math.round(r.height), opacity: getComputedStyle(el).opacity }; })`,
        );
        expect(phoneHints.map(h => ({ action: h.action, text: h.text })), `phone/${scheme} disabled hints`).toEqual([
          { action: "sub-locked", text: "Admin only" },
          { action: "publish", text: "Owner only" },
        ]);
        for (const h of phoneHints) {
          expect(h.width, `phone/${scheme} ${h.action}`).toBeGreaterThan(0);
          expect(h.height, `phone/${scheme} ${h.action}`).toBeGreaterThan(0);
          expect(h.opacity, `phone/${scheme} ${h.action} opacity`).toBe("1");
        }
        expect(await finePage!.evaluate<ContrastFinding[]>(UX8_CONTRAST_MEASURE), `phone/${scheme} UX8 contrast`).toEqual([]);
      }
      await finePage!.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });

      await finePage!.evaluate(`document.querySelector('.atom-phone-sheet [data-action="sub-locked"]').focus();`);
      await realEnter(finePage!);
      await nextFrames(finePage!, 2);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      await finePage!.evaluate(`document.querySelector('.atom-phone-sheet [data-action="sub-locked"]').click();`);
      expect(await finePage!.evaluate<boolean>(`document.querySelector('.atom-phone-sheet') !== null`)).toBe(true);
      expect(await finePage!.evaluate<string>(`document.querySelector('[data-menu-count]').getAttribute('data-menu-count')`)).toBe("0");

      // Long labels on the phone sheet wrap rather than clipping with ellipsis (both top-level and expanded submenu).
      await resize(finePage!, { width: 390, height: 844, mobile: true }, "document.querySelector('.parts-root') !== null");
      await goHash(finePage!, "#action-menu/long");
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet [data-action="open-long"] .atom-menu-label') !== null`)).toBe(true);
      await nextFrames(finePage!, 2);
      const longTop = await finePage!.evaluate<{ whiteSpace: string; cut: number }>(`(() => {
        const el = document.querySelector('.atom-phone-sheet [data-action="open-long"] .atom-menu-label');
        return { whiteSpace: getComputedStyle(el).whiteSpace, cut: el.scrollWidth - el.clientWidth };
      })()`);
      expect(longTop.whiteSpace).toBe("normal");
      expect(longTop.cut).toBeLessThanOrEqual(1);
      await finePage!.evaluate(`[...document.querySelectorAll('.atom-phone-sheet-row')].find(b => b.textContent?.includes('Other editors and preview tools')).click();`);
      expect(await finePage!.until(`document.querySelector('.atom-phone-sheet [data-action="sub-md-long"] .atom-menu-label') !== null`)).toBe(true);
      const longSub = await finePage!.evaluate<{ whiteSpace: string; cut: number }>(`(() => {
        const el = document.querySelector('.atom-phone-sheet [data-action="sub-md-long"] .atom-menu-label');
        return { whiteSpace: getComputedStyle(el).whiteSpace, cut: el.scrollWidth - el.clientWidth };
      })()`);
      expect(longSub.whiteSpace).toBe("normal");
      expect(longSub.cut).toBeLessThanOrEqual(1);
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('.parts-root') !== null");
    }, 30_000);

    test("UX8, contrast, and Tab audit over ALL drawn-page addresses (desktop & phone, light & dark; two Chromes at a time)", async () => {
      await finePage!.go(`${origin}/`);
      await resize(finePage!, { width: 1280, height: 800, mobile: false }, "document.querySelector('[data-state-link]') !== null");
      const allAddresses = await finePage!.evaluate<string[]>(`[...document.querySelectorAll('[data-state-link]')].map(a => a.getAttribute('href'))`);
      expect(allAddresses.length).toBeGreaterThanOrEqual(40);

      const MUST_OPEN_DIALOG = new Set(["#sheet/default", "#sheet/danger", "#sheet/field", "#sheet/busy", "#action-menu/phone", "#picker-field/open"]);
      const MUST_OPEN_MENU = new Set(["#action-menu/desktop", "#action-menu/no-checks"]);
      const MUST_SHOW_HINT = new Set(["#hint/shown"]);

      const runMode = async (mode: "desktop" | "phone", scheme: "light" | "dark", p: Page) => {
        const isPhone = mode === "phone";
        if (isPhone) {
          await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        }
        await p.send("Emulation.setEmulatedMedia", {
          features: [
            ...(isPhone ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }] : []),
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await goHash(p, allAddresses[0]!);
        await resize(p, { width: isPhone ? 390 : 1280, height: isPhone ? 844 : 800, mobile: isPhone }, "document.querySelector('.parts-root') !== null");
        await p.evaluate(`window.__partsErrors = [];`);

        const findings: Record<string, unknown> = {};
        const contrastFindings: Record<string, ContrastFinding[]> = {};
        const pageErrors: Record<string, string[]> = {};
        for (const addr of allAddresses) {
          await goHash(p, addr);
          const id = addr.slice(1);
          let waitExpr = `document.querySelectorAll('.parts-block').length === 1 && document.getElementById(${JSON.stringify(id)}) !== null`;
          if (MUST_OPEN_DIALOG.has(addr)) waitExpr += ` && document.querySelector('dialog[open]') !== null`;
          else if (MUST_OPEN_MENU.has(addr)) waitExpr += ` && document.querySelector('.atom-menu') !== null`;
          else if (addr === "#action-menu/long") waitExpr += ` && (document.querySelector('.atom-menu') !== null || document.querySelector('dialog[open]') !== null)`;
          else if (MUST_SHOW_HINT.has(addr)) waitExpr += ` && document.querySelector('.hint') !== null`;
          expect(await p.until(waitExpr), `${mode}/${scheme} ${addr} failed to render expected state`).toBe(true);
          await nextFrames(p, 1);

          if (MUST_OPEN_DIALOG.has(addr) && addr.startsWith("#sheet/")) {
            const dangerTitleOk = await p.evaluate<boolean>(`(() => {
              const dlg = document.querySelector('dialog[open]');
              if (!dlg || !dlg.querySelector('button.danger')) return true;
              const t = dlg.querySelector('.sheet-title');
              const r = t?.getBoundingClientRect();
              return Boolean(t && t.textContent?.trim() && r && r.width > 0 && r.height > 0);
            })()`);
            expect(dangerTitleOk, `${mode}/${scheme} ${addr} danger sheet must show visible title`).toBe(true);
          }

          if (MUST_SHOW_HINT.has(addr)) {
            const hintOk = await p.evaluate<boolean>(`(() => {
              const r = document.querySelector('.hint')?.getBoundingClientRect();
              return Boolean(r && r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth);
            })()`);
            expect(hintOk, `${mode}/${scheme} ${addr} hint stays inside viewport`).toBe(true);
          }

          const errs = await p.evaluate<string[]>(`(() => { const out = [...(window.__partsErrors || [])]; window.__partsErrors = []; return out; })()`);
          if (errs.length > 0) pageErrors[addr] = errs;

          const m = await p.evaluate<Measured>(UX8_MEASURE(isPhone, isPhone));
          const c = await p.evaluate<ContrastFinding[]>(UX8_CONTRAST_MEASURE);
          // Snapshot menuitem keys and dialog/radio context BEFORE tabbing (Tab closes an open popover menu).
          const preTab = await p.evaluate<{ menuKeys: string[]; nonDialogKeys: string[]; radioGroups: Record<string, string[]> }>(`(() => {
            const all = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")];
            const keyOf = (el, idx) => String(idx) + ":" + (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 20);
            const openDlg = document.querySelector("dialog[open]");
            const openMenu = document.querySelector('.atom-menu[role="menu"]');
            const menuKeys = [];
            const nonDialogKeys = [];
            const radioGroups = {};
            all.forEach((el, idx) => {
              const k = keyOf(el, idx);
              if (openMenu && openMenu.contains(el) && el.matches('[role="menuitem"], [role="menuitemcheckbox"]')) menuKeys.push(k);
              if (openDlg && !openDlg.contains(el)) nonDialogKeys.push(k);
              if (el.tagName === "INPUT" && el.getAttribute("type") === "radio" && el.getAttribute("name")) {
                const nm = el.getAttribute("name");
                (radioGroups[nm] ??= []).push(k);
              }
            });
            return { menuKeys, nonDialogKeys, radioGroups };
          })()`);
          const tab = await tabbingOnPage(p, m.controls);

          // Exact per-control Tab exclusions (never drop an entire address):
          // - Modal <dialog open>: only background controls outside the dialog are inert.
          // - Open desktop .atom-menu: only [role=menuitem]/[role=menuitemcheckbox] are walked by arrows.
          // - Native radio group: only sibling radios of a group that has at least one reached radio.
          const menuSet = new Set(preTab.menuKeys);
          const nonDialogSet = new Set(preTab.nonDialogKeys);
          const missedSet = new Set(tab.missed);
          const siblingRadioSet = new Set<string>();
          for (const keys of Object.values(preTab.radioGroups)) {
            if (keys.some(k => !missedSet.has(k))) {
              for (const k of keys) siblingRadioSet.add(k);
            }
          }
          const realTabMissed = tab.missed.filter(k => !menuSet.has(k) && !nonDialogSet.has(k) && !siblingRadioSet.has(k));

          // On fine-pointer desktop, compare each dense control against its own UX3 size (never one shared 29 px floor).
          let badTargets = m.targets;
          if (!isPhone && badTargets.length > 0) {
            badTargets = await p.evaluate<string[]>(`(() => {
              const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden], [inert]"); };
              const name = el => (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || el.textContent || el.getAttribute("title") || "").trim();
              const controls = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")].filter(shown);
              const touchables = [...controls, ...[...document.querySelectorAll('[role="option"]')].filter(shown)];
              const out = [];
              for (const el of touchables) {
                const r = el.getBoundingClientRect();
                let minDim = 43.5;
                if (el.matches(".atom-menu-item, .row-dots-btn")) minDim = 29.5;
                else if (el.matches(".note-link")) minDim = 17.5;
                else if (el.matches(".tag-chip")) minDim = 27.5;
                else if (el.matches(".atoms-bin-dots, .atoms-sel-btn, .bin-toast-undo, .button.small, .segmented-btn") || el.closest(".atoms-selection-bar, .bin-toast")) minDim = 31.5;
                else if (el.matches(".button")) minDim = 35.5;
                else if (el.closest(".atoms-bar-actions, .atoms-bar-lead, .atoms-list-header, .atoms-list-row, .col-row, .tree-row, .side-search, .side-place, .side-you, .draft-bar")) minDim = 29.5;
                if (r.width < minDim || r.height < minDim) {
                  out.push(name(el).slice(0, 30) + " " + Math.round(r.width) + "x" + Math.round(r.height) + " (min " + minDim + ")");
                }
              }
              return out;
            })()`);
          }

          const issues: Record<string, unknown> = {};
          if (m.small.length) issues.small = m.small;
          if (m.bodySmall.length) issues.bodySmall = m.bodySmall;
          if (badTargets.length) issues.targets = badTargets;
          if (m.overlaps.length) issues.overlaps = m.overlaps;
          if (m.unnamed.length) issues.unnamed = m.unnamed;
          if (m.buttonOverflow.length) issues.buttonOverflow = m.buttonOverflow;
          if (m.sideways) issues.sideways = true;
          if (realTabMissed.length) issues.tabMissed = realTabMissed;
          if (tab.unshown.length) issues.tabUnshown = tab.unshown;
          if (Object.keys(issues).length > 0) findings[addr] = issues;
          if (c.length > 0) contrastFindings[addr] = c;
        }
        return { mode, scheme, findings, contrastFindings, pageErrors };
      };

      // Run at most two Chromes at a time: desktop (light + dark), then phone (light + dark).
      const dDark = await openChrome(chrome!, { finePointer: true });
      await installErrorRecorder(dDark);
      let desktopResults: Awaited<ReturnType<typeof runMode>>[];
      try {
        desktopResults = await Promise.all([
          runMode("desktop", "light", finePage!),
          runMode("desktop", "dark", dDark),
        ]);
      } finally {
        await dDark.close();
      }

      const pLight = await openChrome(chrome!);
      const pDark = await openChrome(chrome!);
      await Promise.all([installErrorRecorder(pLight), installErrorRecorder(pDark)]);
      let phoneResults: Awaited<ReturnType<typeof runMode>>[];
      try {
        phoneResults = await Promise.all([
          runMode("phone", "light", pLight),
          runMode("phone", "dark", pDark),
        ]);
      } finally {
        await Promise.all([pLight.close(), pDark.close()]);
      }

      const summary = [...desktopResults, ...phoneResults]
        .filter(r => Object.keys(r.findings).length > 0 || Object.keys(r.contrastFindings).length > 0 || Object.keys(r.pageErrors).length > 0)
        .map(r => ({ mode: r.mode, scheme: r.scheme, ux8: r.findings, contrast: r.contrastFindings, errors: r.pageErrors }));
      expect(summary).toEqual([]);
    }, 120_000);

    test("UX3, UX4, UX7: fine-pointer button geometry (36/32/4px/no shadow) and real mouse rest/hover/pressed colours", async () => {
      const p = finePage!;
      await p.go(`${origin}/`);
      await resize(p, { width: 1280, height: 800, mobile: false }, "document.querySelector('[data-part]') !== null");
      for (const scheme of ["light", "dark"] as const) {
        await p.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        });
        await p.evaluate(`location.hash = "#button/plain"`);
        await p.until(`document.querySelectorAll('.button').length >= 1`);
        await p.evaluate(`location.hash = ""`);
        await p.until(`document.querySelector('[data-part-card="Button"]') !== null`);
        await nextFrames(p, 2);

        const kinds = ["primary", "plain", "danger", "quiet"] as const;
        for (const kind of kinds) {
          const sel = `[data-part-card="Button"] .button.${kind}:not(:disabled):not(.small):not(.busy-shown)`;
          const rest = await p.evaluate<{ bg: string; h: number; r: string; sh: string; fw: string; x: number; y: number } | null>(`(() => {
            const el = document.querySelector(${JSON.stringify(sel)});
            if (!el) return null;
            el.scrollIntoView({ block: "center" });
            const rect = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return { bg: cs.backgroundColor, h: rect.height, r: cs.borderRadius, sh: cs.boxShadow, fw: cs.fontWeight, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          })()`);
          expect(rest, `${scheme} ${kind} present`).not.toBeNull();
          expect(Math.abs(rest!.h - 36), `${scheme} ${kind} height=${rest!.h}`).toBeLessThanOrEqual(0.5);
          expect(rest!.r, `${scheme} ${kind} radius`).toBe("4px");
          expect(rest!.sh, `${scheme} ${kind} shadow`).toBe("none");
          expect(rest!.fw, `${scheme} ${kind} fontWeight`).toBe("500");

          // Move away first, then hover, then press with a real mouse.
          await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
          await nextFrames(p, 2);
          const restBg = await p.evaluate<string>(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).backgroundColor`);

          await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rest!.x, y: rest!.y });
          await nextFrames(p, 2);
          const hoverBg = await p.evaluate<string>(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).backgroundColor`);

          // mouse-at: static parts gallery card scrolled into view and held down to sample :active colour
          await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rest!.x, y: rest!.y, button: "left", clickCount: 1 });
          await nextFrames(p, 2);
          const activeBg = await p.evaluate<string>(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).backgroundColor`);

          await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rest!.x, y: rest!.y, button: "left", clickCount: 1 });
          await nextFrames(p, 2);

          expect(hoverBg, `${scheme} ${kind}: hover !== rest (${restBg} vs ${hoverBg})`).not.toBe(restBg);
          expect(activeBg, `${scheme} ${kind}: active !== hover (${hoverBg} vs ${activeBg})`).not.toBe(hoverBg);
          expect(activeBg, `${scheme} ${kind}: active !== rest (${restBg} vs ${activeBg})`).not.toBe(restBg);
        }

        // Small button is exact 32 px with 4 px radius, no shadow, and font-weight 500.
        const small = await p.evaluate<{ h: number; r: string; sh: string; fw: string } | null>(`(() => {
          const el = document.querySelector('[data-part-card="Button"] .button.small:not(:disabled)');
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { h: el.getBoundingClientRect().height, r: cs.borderRadius, sh: cs.boxShadow, fw: cs.fontWeight };
        })()`);
        expect(small, `${scheme} small button present`).not.toBeNull();
        expect(Math.abs(small!.h - 32), `${scheme} small height=${small!.h}`).toBeLessThanOrEqual(0.5);
        expect(small!.r).toBe("4px");
        expect(small!.sh).toBe("none");
        expect(small!.fw, `${scheme} small fontWeight`).toBe("500");
      }

      // Cure #3: edges in forced colours (1px solid on .button, .atoms-sel-btn, .sheet, .atom-menu).
      await p.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "forced-colors", value: "active" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      for (const [hash, sel] of [
        ["#button/plain", ".button.plain"],
        ["#selection-bar/desktop", ".atoms-sel-btn"],
        ["#sheet/danger", "dialog[open].sheet, .sheet"],
        ["#action-menu/desktop", ".atom-menu"],
      ] as const) {
        await p.evaluate(`location.hash = ${JSON.stringify(hash)}`);
        expect(await p.until(`document.querySelector(${JSON.stringify(sel)}) !== null`), `forced-colors ${hash} ${sel}`).toBe(true);
        await nextFrames(p, 2);
        const edge = await p.evaluate<{ w: string; s: string }>(`(() => {
          const cs = getComputedStyle(document.querySelector(${JSON.stringify(sel)}));
          return { w: cs.borderTopWidth, s: cs.borderTopStyle };
        })()`);
        expect(edge, `forced-colors ${sel}`).toEqual({ w: "1px", s: "solid" });
      }
      await p.send("Emulation.setEmulatedMedia", { features: [] });
      await p.send("Emulation.setEmulatedMedia", { features: [] });
    }, 60_000);

    test("UX7: Banner icon centers on single-line text, stays beside line one when narrow, and wraps actions underneath", async () => {
      const p = finePage!;
      await p.evaluate(`location.hash = "#banner/info-action"`);
      await resize(p, { width: 1280, height: 800, mobile: false }, "document.querySelector('.banner .icon') !== null");
      await nextFrames(p, 2);

      const wide = await p.evaluate<{ iconCenter: number; textCenter: number; iconTop: number; textTop: number; lines: number; iconRight: number; textLeft: number } | null>(`(() => {
        const icon = document.querySelector(".banner .icon");
        const text = document.querySelector(".banner-text");
        if (!icon || !text) return null;
        const ir = icon.getBoundingClientRect();
        const tr = text.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(text);
        const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        return {
          iconCenter: ir.top + ir.height / 2,
          textCenter: tr.top + tr.height / 2,
          iconTop: ir.top,
          textTop: tr.top,
          lines: rects.length,
          iconRight: ir.right,
          textLeft: tr.left,
        };
      })()`);
      expect(wide, "wide #banner/info-action present").not.toBeNull();
      expect(wide!.lines, "wide banner stays single line").toBe(1);
      expect(wide!.iconRight, "icon sits left of text").toBeLessThanOrEqual(wide!.textLeft + 1);
      expect(
        Math.abs(wide!.iconCenter - wide!.textCenter),
        `wide banner icon/text vertical center diff (${wide!.iconCenter} vs ${wide!.textCenter})`,
      ).toBeLessThanOrEqual(0.5);

      await p.evaluate(`location.hash = "#banner/failure"`);
      expect(await p.until(`document.querySelector(".banner .icon") !== null && document.querySelector(".banner-text")?.textContent?.includes("Could not save")`), "banner/failure loaded").toBe(true);
      await nextFrames(p, 2);

      const narrow = await p.evaluate<{ iconCenter: number; firstLineCenter: number; iconRight: number; firstLineLeft: number; iconTop: number; firstLineBottom: number; lines: number; leadBottom: number; actionsTop: number } | null>(`(() => {
        const banner = document.querySelector(".banner");
        const parent = banner?.parentElement;
        const icon = banner?.querySelector(".icon");
        const text = banner?.querySelector(".banner-text");
        const lead = banner?.querySelector(".banner-lead");
        const actions = banner?.querySelector(".banner-actions");
        if (!banner || !parent || !icon || !text || !lead || !actions) return null;
        const prev = parent.getAttribute("style");
        parent.style.width = "190px";
        try {
          const ir = icon.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(text);
          const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
          const first = rects[0];
          if (!first) return null;
          return {
            iconCenter: ir.top + ir.height / 2,
            firstLineCenter: first.top + first.height / 2,
            iconRight: ir.right,
            firstLineLeft: first.left,
            iconTop: ir.top,
            firstLineBottom: first.bottom,
            lines: rects.length,
            leadBottom: lead.getBoundingClientRect().bottom,
            actionsTop: actions.getBoundingClientRect().top,
          };
        } finally {
          if (prev === null) parent.removeAttribute("style");
          else parent.setAttribute("style", prev);
        }
      })()`);
      expect(narrow, "narrow #banner/failure measured").not.toBeNull();
      expect(narrow!.lines, `narrow banner wraps (${narrow!.lines} lines)`).toBeGreaterThanOrEqual(2);
      expect(narrow!.iconRight, "narrow banner icon stays left of first line").toBeLessThanOrEqual(narrow!.firstLineLeft + 1);
      expect(narrow!.iconTop, "narrow banner icon overlaps first line vertically").toBeLessThan(narrow!.firstLineBottom);
      expect(narrow!.actionsTop, `narrow banner actions (${narrow!.actionsTop}) wrap underneath lead (${narrow!.leadBottom})`).toBeGreaterThanOrEqual(narrow!.leadBottom - 0.5);
      expect(
        Math.abs(narrow!.iconCenter - narrow!.firstLineCenter),
        `narrow banner icon/line-1 center diff (${narrow!.iconCenter} vs ${narrow!.firstLineCenter})`,
      ).toBeLessThanOrEqual(0.5);
    }, 60_000);
  }
});

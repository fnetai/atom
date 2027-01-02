// Shared UX8 DOM measurement, Tab reachability, and computed contrast helpers for Chrome shell tests.
// Used by both `src/server/shell-people.test.ts` and `src/server/shell-parts-page.test.ts` so rules never drift.

import type { Page } from "./chrome";

/** What the page holds that UX2, UX3 and UX4 ask of it, measured as the browser drew it. */
export interface Measured {
  small: string[];
  bodySmall: string[];
  targets: string[];
  overlaps: string[];
  unnamed: string[];
  buttonOverflow: string[];
  sideways: boolean;
  controls: number;
}

export interface ContrastFinding {
  text: string;
  fg: string;
  bg: string;
  ratio: number;
  min: number;
}

export const UX8_MEASURE = (phone: boolean, touch: boolean) => `(() => {
  const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden], [inert]"); };
  const name = el => (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || el.textContent || el.getAttribute("title") || "").trim();
  const fine = !${touch} && matchMedia("(hover: hover) and (pointer: fine)").matches;
  const out = { small: [], bodySmall: [], targets: [], overlaps: [], unnamed: [], buttonOverflow: [], sideways: false, controls: 0 };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode()); ) {
    const text = node.textContent.trim();
    const el = node.parentElement;
    if (!text || !el || !shown(el) || el.closest(".visually-hidden")) continue;
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (size < 13) out.small.push(text.slice(0, 30) + " " + size);
    if (el.closest(".row-title, .field-input, .empty, .field-row, .you-name, .kv-quiet, .address-name") && size < (${phone} ? 17 : 15)) out.bodySmall.push(text.slice(0, 30) + " " + size);
  }
  const controls = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")].filter(shown);
  // Roving-tabindex controls (Activity role=tab and Atoms list rows with tabindex=-1) are reached by Arrow keys, not Tab (AC9, UX4).
  out.controls = controls.filter(el => el.getAttribute("tabindex") !== "-1").length;
  // Also measure ARIA combobox options (role=option) for UX3 touch targets and overlaps (not Tab-stopped).
  const touchables = [...controls, ...[...document.querySelectorAll('[role="option"]')].filter(shown)];
  const boxes = touchables.map(el => ({ el, r: el.getBoundingClientRect() }));
  for (const { el, r } of boxes) {
    const after = getComputedStyle(el, "::after");
    const hasHitAfter = after.content !== "none" && after.content !== "" && after.position === "absolute" && after.pointerEvents !== "none";
    const hitW = hasHitAfter ? Math.max(r.width, parseFloat(after.width) || 0) : r.width;
    const hitH = hasHitAfter ? Math.max(r.height, parseFloat(after.height) || 0) : r.height;
    // UX3: touch (phone/tablet) requires >= 44; fine-pointer desktop allows 36px buttons, 32px small buttons/toolbar/search/segmented controls, 30px tree/col rows, 28px tag chips, inline note links.
    const isDense = fine && !!el.closest(".atoms-bar-actions, .atoms-bar-lead, .atoms-list-header, .atoms-list-row, .col-row, .tree-row, .side-search, .side-place, .side-you, .draft-bar");
    const minDim = isDense ? 29.5 : fine && el.matches(".note-link") ? 17.5 : fine && el.matches(".tag-chip") ? 27.5 : fine && el.matches(".button.small, .segmented-btn") ? 31.5 : fine && el.matches(".button") ? 35.5 : 43.5;
    if (hitW < minDim || hitH < minDim) out.targets.push(name(el).slice(0, 30) + " " + Math.round(hitW) + "x" + Math.round(hitH));
    if (!name(el)) out.unnamed.push(el.outerHTML.slice(0, 60));
    if (el.classList.contains("button")) {
      if (el.scrollWidth > el.clientWidth + 1) {
        out.buttonOverflow.push(name(el).slice(0, 30) + " scroll " + Math.round(el.scrollWidth) + ">" + Math.round(el.clientWidth));
      } else {
        const bw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let tn; (tn = bw.nextNode()); ) {
          if (!tn.textContent.trim() || tn.parentElement?.closest(".visually-hidden")) continue;
          range.selectNodeContents(tn);
          for (const tr of range.getClientRects()) {
            if (tr.width === 0 || tr.height === 0) continue;
            if (tr.left < r.left - 1 || tr.right > r.right + 1 || tr.top < r.top - 1 || tr.bottom > r.bottom + 1) {
              out.buttonOverflow.push(name(el).slice(0, 30) + " text outside box");
              break;
            }
          }
        }
      }
    }
  }
  // Two controls on one spot: of those a finger reaches, at the top where they lie and on the screen
  // (a row scrolled under the bar at the bottom is under it, as on any phone, and is not touched there).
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

/**
 * Checks computed contrast of visible text nodes, `input`/`textarea` values and placeholders
 * (4.5:1 normal, 3:1 large text >= 24 px or bold >= 18.66 px), and standalone SVG signs inside icon
 * buttons/links (3:1) against their real composited ancestor background using a 1x1 canvas so any
 * CSS color syntax (`rgb`, `color(srgb)`, `oklch`, `color-mix`, etc.) is decoded cleanly.
 * Unparseable colors and text over `background-image` / gradients are reported as findings rather
 * than silently skipped. Ancestor `opacity` multiplies through to the root even after an opaque
 * descendant stops background collection. Control edges (3:1) are not measured here yet.
 */
export const UX8_CONTRAST_MEASURE = `(() => {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const parseColor = raw => {
    if (!ctx || typeof raw !== "string" || !raw.trim()) return null;
    if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && !CSS.supports("color", raw)) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgb(1, 2, 3)";
    ctx.fillStyle = raw;
    const first = ctx.fillStyle;
    ctx.fillStyle = "rgb(4, 5, 6)";
    ctx.fillStyle = raw;
    if (ctx.fillStyle !== first) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const blend = (top, bot) => {
    const a = top[3] + bot[3] * (1 - top[3]);
    if (a <= 0) return [0, 0, 0, 0];
    return [
      (top[0] * top[3] + bot[0] * bot[3] * (1 - top[3])) / a,
      (top[1] * top[3] + bot[1] * bot[3] * (1 - top[3])) / a,
      (top[2] * top[3] + bot[2] * bot[3] * (1 - top[3])) / a,
      a,
    ];
  };
  const pageBg = matchMedia("(prefers-color-scheme: dark)").matches ? [0, 0, 0, 1] : [255, 255, 255, 1];
  const composite = (el, fgRaw, extraOp = 1) => {
    let subFg = [fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * extraOp];
    let subBg = [0, 0, 0, 0];
    let hasImage = false;
    let effOpacity = extraOp;
    let badColor = null;
    for (let cur = el; cur; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      const opRaw = parseFloat(cs.opacity);
      const op = Number.isFinite(opRaw) ? opRaw : 1;
      effOpacity *= op;
      if (subBg[3] < 0.999) {
        if (cs.backgroundImage && cs.backgroundImage !== "none") hasImage = true;
        const c = parseColor(cs.backgroundColor);
        if (c === null) {
          badColor = cs.backgroundColor;
        } else if (c[3] > 0) {
          subFg = blend(subFg, c);
          subBg = blend(subBg, c);
        }
      }
      if (op < 0.999) {
        subFg = [subFg[0], subFg[1], subFg[2], subFg[3] * op];
        subBg = [subBg[0], subBg[1], subBg[2], subBg[3] * op];
      }
    }
    const fg = blend(subFg, pageBg);
    const bg = blend(subBg, pageBg);
    return { fg, bg, hasImage, effOpacity, badColor };
  };
  const lum = c => {
    const ch = v => { const n = v / 255; return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
  };
  const ratio = (a, b) => {
    const la = lum(a), lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const fmt = c => "rgb(" + Math.round(c[0]) + "," + Math.round(c[1]) + "," + Math.round(c[2]) + ")";
  const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden], [inert]"); };
  const bad = [];
  const checkItem = (label, el, rawColor, min, extraOp = 1) => {
    const fgRaw = parseColor(rawColor);
    if (fgRaw === null) {
      bad.push({ text: label, fg: "unparsed:" + rawColor, bg: "unknown", ratio: 0, min });
      return;
    }
    const info = composite(el, fgRaw, extraOp);
    if (info.effOpacity <= 0.001) return;
    if (info.badColor !== null) {
      bad.push({ text: label, fg: rawColor, bg: "unparsed:" + info.badColor, ratio: 0, min });
      return;
    }
    if (info.hasImage) {
      bad.push({ text: label, fg: rawColor, bg: "background-image", ratio: 0, min });
      return;
    }
    const r = ratio(info.fg, info.bg);
    if (r + 0.01 < min) bad.push({ text: label, fg: fmt(info.fg), bg: fmt(info.bg), ratio: Number(r.toFixed(2)), min });
  };

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode()); ) {
    const text = node.textContent.trim();
    const el = node.parentElement;
    if (!text || !el || !shown(el) || el.closest(".visually-hidden")) continue;
    if (el.closest("[disabled], [aria-disabled='true'], .disabled") && !el.closest(".atom-menu-hint")) continue;
    const cs = getComputedStyle(el);
    const size = parseFloat(cs.fontSize);
    const weight = Number(cs.fontWeight) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    checkItem(text.slice(0, 30), el, cs.color, large ? 3 : 4.5);
  }

  for (const field of document.querySelectorAll("input, textarea")) {
    if (!shown(field) || field.matches("[disabled], [aria-disabled='true'], .disabled") || field.closest("[disabled], [aria-disabled='true'], .disabled")) continue;
    const t = (field.getAttribute("type") || "").toLowerCase();
    if (field.tagName === "INPUT" && ["hidden", "checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(t)) continue;
    const cs = getComputedStyle(field);
    const size = parseFloat(cs.fontSize);
    const weight = Number(cs.fontWeight) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    const min = large ? 3 : 4.5;
    if (field.value && field.value.trim() !== "") {
      checkItem("value:" + field.value.trim().slice(0, 24), field, cs.color, min);
    } else if (field.placeholder && field.placeholder.trim() !== "") {
      const ps = getComputedStyle(field, "::placeholder");
      const pOp = parseFloat(ps.opacity);
      checkItem("placeholder:" + field.placeholder.trim().slice(0, 24), field, ps.color, min, Number.isFinite(pOp) ? pOp : 1);
    }
  }

  for (const btn of document.querySelectorAll("button, a[href]")) {
    if (!shown(btn) || btn.matches("[disabled], [aria-disabled='true'], .disabled") || btn.closest("[disabled], [aria-disabled='true'], .disabled")) continue;
    if ((btn.textContent ?? "").trim() !== "") continue;
    const svg = btn.querySelector("svg");
    if (!svg || !shown(svg)) continue;
    const cs = getComputedStyle(svg);
    const lbl = (btn.getAttribute("aria-label") || btn.getAttribute("title") || "icon").trim().slice(0, 24);
    checkItem("svg:" + lbl, svg, cs.color, 3);
  }
  return bad;
})()`;

/**
 * Presses Tab as often as there are controls, and panes that take the focus themselves (UX20: a
 * pane with nothing in it to focus is in the order of Tab), and more: which controls were reached
 * (a pane reached is not counted: it is no control), and whether each showed its focus.
 */
export async function tabbingOnPage(page: Page, count: number): Promise<{ reached: number; missed: string[]; unshown: string[] }> {
  // Tab starts from where the focus last was, not from a blur (the sequential focus navigation
  // starting point): put it at the start of the page, so the first Tab reaches the first control
  // and none is skipped at the turn back to the browser (a queue miss of #249 missed "Hide side bar").
  // Behind an open sheet the page is inert and takes no focus: there the start is the sheet itself.
  await page.evaluate(`(() => {
    document.activeElement?.blur();
    window.scrollTo(0, 0);
    const start = [...document.querySelectorAll("dialog:modal")].at(-1) ?? document.body;
    const had = start.getAttribute("tabindex");
    start.setAttribute("tabindex", "-1");
    start.focus({ preventScroll: true });
    if (had === null) start.removeAttribute("tabindex"); else start.setAttribute("tabindex", had);
  })()`);
  const panes = await page.evaluate<number>(`document.querySelectorAll('[data-pane][tabindex="0"]').length`);
  const expected = await page.evaluate<string[]>(`(() => {
    const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden], [inert]"); };
    const all = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")];
    return all
      .map((el, idx) => ({ el, idx }))
      .filter(({ el }) => shown(el) && el.getAttribute("tabindex") !== "-1")
      .map(({ el, idx }) => String(idx) + ":" + (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 20));
  })()`);
  const seen = new Set<string>();
  const unshown: string[] = [];
  for (let i = 0; i < count + panes + 2; i++) {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const focused = await page.evaluate<{ key: string; ringShown: boolean } | null>(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const all = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")];
      const idx = all.indexOf(el);
      if (idx === -1) return null;
      const hasOutline = node => {
        const cs = getComputedStyle(node);
        return cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
      };
      const isTextField = el.matches("input, textarea");
      const ringShown = hasOutline(el) || (isTextField && el.parentElement !== null && el.parentElement.matches(":focus-within") && hasOutline(el.parentElement));
      return { key: String(idx) + ":" + (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 20), ringShown };
    })()`);
    if (focused === null) continue;
    // A pane that takes the focus itself (UX20) is no control to count, but its focus is to be seen (UX4).
    if (!focused.key.startsWith("-1:")) seen.add(focused.key);
    if (!focused.ringShown && !unshown.includes(focused.key)) unshown.push(focused.key);
  }
  const missed = expected.filter(key => !seen.has(key));
  return { reached: seen.size, missed, unshown };
}

// UX4, UX6, UX7 (the-shell-for-people.md), with no browser: the tokens' colours read in the light
// and the dark at WCAG AA's contrast; a sentence of the shell for every failure of the contract;
// and no colour or length in pixels in a view's files, only in the tokens.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SAID } from "../shell/words";

const SHELL = join(import.meta.dir, "..", "shell");
const ROOT = join(import.meta.dir, "..", "..");

/** The tokens of tokens.css: the light ones, and the dark ones laid over them. */
function tokens(): { light: Record<string, string>; dark: Record<string, string> } {
  const css = readFileSync(join(SHELL, "ui", "tokens.css"), "utf8");
  const read = (block: string) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]));
  const light = read(css.slice(0, css.indexOf("@media")));
  const darkBlock = css.slice(css.indexOf("prefers-color-scheme: dark"));
  const dark = { ...light, ...read(darkBlock.slice(0, darkBlock.indexOf("}\n}"))) };
  return { light, dark };
}

/** WCAG's relative luminance of a colour written #rrggbb. */
function luminance(hex: string): number {
  const channel = (at: number) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** The pairs text is set in, and the least each may be: 4.5 for text, 3 for the edge of a control. */
const PAIRS: [string, string, number][] = [
  ["ink", "ground", 4.5],
  ["ink", "pane", 4.5],
  ["ink", "raised", 4.5],
  ["soft", "raised", 4.5],
  ["accent-ink", "raised", 4.5],
  ["focus", "raised", 3],
  ["ink", "side", 4.5],
  ["ink", "selected", 4.5],
  ["soft", "ground", 4.5],
  ["soft", "pane", 4.5],
  ["soft", "side", 4.5],
  ["soft", "selected", 4.5],
  ["on-accent", "accent", 4.5],
  ["accent-ink", "pane", 4.5],
  ["accent-ink", "ground", 4.5],
  ["accent-ink", "side", 4.5],
  ["danger", "pane", 4.5],
  ["danger", "ground", 4.5],
  ["danger", "raised", 4.5],
  ["ink", "sheet-group", 4.5],
  ["soft", "sheet-group", 4.5],
  ["accent-ink", "sheet-group", 4.5],
  ["danger", "sheet-group", 4.5],
  ["pane", "ink", 4.5],
  ["focus", "pane", 3],
  ["focus", "ground", 3],
  ["accent", "pane", 3],
  ["ink", "notice", 4.5],
  ["ink", "notice-failure", 4.5],
  ["accent-ink", "notice", 4.5],
  ["danger", "notice", 4.5],
  ["danger", "notice-failure", 3],
  ["accent-ink", "notice-failure", 4.5],
  ["on-tile", "tile", 4.5],
  ["on-monogram", "monogram", 4.5],
  ["on-mark", "mark", 4.5],
  ["on-mark-focus", "mark-focus", 4.5],
  ["mark-focus", "accent", 3],
  ["control-off", "pane", 3],
  ["on-accent", "control-off", 3],
  ["ink", "selected-row", 4.5],
  ["soft", "selected-row", 4.5],
  ["ink", "tree-bg", 4.5],
  ["soft", "tree-bg", 4.5],
  ["ink", "tile-bg", 4.5],
  ["soft", "tile-bg", 4.5],
  ["draft-ink", "tree-bg", 4.5],
  ["draft-ink", "selected-row", 4.5],
  ["icon-folder", "pane", 3],
  ["icon-data", "pane", 3],
];

/** Every file of a view and of the design system but the tokens. */
function viewFiles(folder = SHELL): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return viewFiles(path);
    return /\.(css|tsx|ts)$/.test(entry.name) && entry.name !== "tokens.css" ? [path] : [];
  });
}

describe("the shell's design (UX2, UX4, UX6, UX7)", () => {
  test("UX2 text is sized in rem, by the tokens, and the page never forbids zooming", () => {
    const sized: string[] = [];
    for (const file of viewFiles().filter(file => file.endsWith(".css"))) {
      for (const [n, line] of readFileSync(file, "utf8").split("\n").entries()) {
        const size = line.match(/font-size:\s*([^;]+);/)?.[1];
        if (size !== undefined && !/^var\(--text-[a-z]+\)$/.test(size.trim())) sized.push(`${file.slice(SHELL.length + 1)}:${n + 1}: ${size}`);
      }
    }
    expect(sized).toEqual([]);
    const { light } = tokens();
    for (const name of ["text-body", "text-small", "text-caption", "text-title", "text-large"]) expect([name, light[name]]).toEqual([name, expect.stringMatching(/^[0-9.]+rem$/)]);
    const page = readFileSync(join(SHELL, "index.html"), "utf8");
    const viewport = page.match(/<meta name="viewport" content="([^"]+)"/)?.[1] ?? "";
    expect(viewport).not.toMatch(/maximum-scale|user-scalable\s*=\s*(no|0)/);
  });

  test("UX4 the page keeps out of a phone's notch and home bar", () => {
    const page = readFileSync(join(SHELL, "index.html"), "utf8");
    expect(page).toContain("viewport-fit=cover");
    const components = readFileSync(join(SHELL, "ui", "components.css"), "utf8");
    for (const edge of ["top", "bottom", "left", "right"]) expect([edge, components.includes(`env(safe-area-inset-${edge})`)]).toEqual([edge, true]);
  });

  test("UX4 the colours text is set in read at WCAG AA, in the light and the dark", () => {
    const { light, dark } = tokens();
    const short: string[] = [];
    for (const [scheme, values] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      for (const [text, ground, least] of PAIRS) {
        const ratio = contrast(values[text]!, values[ground]!);
        if (!(ratio >= least)) short.push(`${scheme}: ${text} on ${ground} is ${ratio.toFixed(2)}, at least ${least}`);
      }
    }
    expect(short).toEqual([]);
  });

  test("UX6 every failure of the contract has a sentence of the shell's", () => {
    const model = readFileSync(join(ROOT, "contract", "model.ts"), "utf8");
    const union = model.slice(model.indexOf("export type ErrorCode ="), model.indexOf(";", model.indexOf("export type ErrorCode =")));
    const names = [...union.matchAll(/"([a-z_.]+)"/g)].map(([, name]) => name!);
    expect(names.length).toBeGreaterThan(50);
    expect(names.filter(name => !SAID[name])).toEqual([]);
    // and none is only its name again
    expect(Object.entries(SAID).filter(([name, sentence]) => sentence.includes(name))).toEqual([]);
  });

  test("UX7 no view's file holds a colour or a length in pixels: those are the tokens'", () => {
    const found: string[] = [];
    for (const file of viewFiles()) {
      const text = readFileSync(file, "utf8");
      for (const [n, line] of text.split("\n").entries()) {
        if (/#[0-9a-fA-F]{3,8}\b(?![\w-])/.test(line.replace(/aria-[a-z]+|#atom|href="#/g, "")) || /\b(rgb|rgba|hsl|hsla)\(/.test(line) || /\b(?![01]px)\d+(\.\d+)?px\b/.test(line)) {
          found.push(`${file.slice(SHELL.length + 1)}:${n + 1}: ${line.trim()}`);
        }
      }
    }
    expect(found).toEqual([]);
  });
});

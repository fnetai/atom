// UX4, UX6, UX7 (the-shell-for-people.md), with no browser: the tokens' colours read in the light
// and the dark at WCAG AA's contrast; a sentence of the shell for every failure of the contract;
// and no colour or length in pixels in a view's files, only in the tokens.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { SAID } from "../shell/words";

const SHELL = join(import.meta.dir, "..", "shell");
const ROOT = join(import.meta.dir, "..", "..");

/** The tokens of tokens.css and focus.css: the light ones, and the dark ones laid over them. */
function tokens(): { light: Record<string, string>; dark: Record<string, string> } {
  const read = (block: string) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]));
  const parse = (css: string) => {
    const light = read(css.slice(0, css.indexOf("@media")));
    const darkAt = css.indexOf("prefers-color-scheme: dark");
    const darkSlice = darkAt >= 0 ? css.slice(darkAt) : "";
    const dark = darkSlice ? read(darkSlice.slice(0, darkSlice.indexOf("}\n}"))) : {};
    return { light, dark };
  };
  const base = parse(readFileSync(join(SHELL, "ui", "tokens.css"), "utf8"));
  const focus = parse(readFileSync(join(SHELL, "ui", "focus.css"), "utf8"));
  const light = { ...base.light, ...focus.light };
  const dark = { ...light, ...base.dark, ...focus.dark };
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
  ["on-accent", "btn-primary-hover", 4.5],
  ["on-accent", "btn-primary-active", 4.5],
  ["accent-ink", "pane", 4.5],
  ["accent-ink", "ground", 4.5],
  ["accent-ink", "side", 4.5],
  ["accent-ink", "tile-bg", 4.5],
  ["danger", "pane", 4.5],
  ["danger", "ground", 4.5],
  ["danger", "raised", 4.5],
  ["danger", "selected", 4.5],
  ["danger", "btn-danger", 4.5],
  ["danger", "btn-danger-hover", 4.5],
  ["danger", "btn-danger-active", 4.5],
  ["ink", "sheet-group", 4.5],
  ["soft", "sheet-group", 4.5],
  ["accent-ink", "sheet-group", 4.5],
  ["danger", "sheet-group", 4.5],
  ["pane", "ink", 4.5],
  ["focus", "pane", 3],
  ["focus", "ground", 3],
  ["accent", "pane", 3],
  ["ink", "notice", 4.5],
  ["ink", "notice-warning", 4.5],
  ["soft", "notice-warning", 4.5],
  ["accent-ink", "notice-warning", 4.5],
  ["draft-ink", "notice-warning", 4.5],
  ["ink", "notice-failure", 4.5],
  ["accent-ink", "notice", 4.5],
  ["danger", "notice", 4.5],
  ["danger", "notice-failure", 3],
  ["accent-ink", "notice-failure", 4.5],
  ["on-tile", "tile", 4.5],
  ["on-monogram", "monogram", 4.5],
  ["on-mark", "mark", 4.5],
  ["control-off", "pane", 3],
  ["on-accent", "control-off", 3],
  ["ink", "selected-row", 4.5],
  ["ink", "segment-on", 4.5],
  ["soft", "selected-row", 4.5],
  ["accent-ink", "selected-row", 4.5],
  ["focus", "selected-row", 3],
  ["ink", "tree-bg", 4.5],
  ["soft", "tree-bg", 4.5],
  ["ink", "tile-bg", 4.5],
  ["soft", "tile-bg", 4.5],
  ["draft-ink", "tree-bg", 4.5],
  ["draft-ink", "selected-row", 4.5],
  ["icon-folder", "pane", 3],
  ["icon-data", "pane", 3],
  ["ink", "desk", 4.5],
  ["soft", "desk", 4.5],
  ["accent-ink", "desk", 4.5],
  ["focus", "desk", 3],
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
    const edTheme = readFileSync(join(ROOT, "apps", "editor", "theme.ts"), "utf8");
    const edRead = (block: string) =>
      Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]));
    const edLight = edRead(edTheme.slice(edTheme.indexOf(":root {"), edTheme.indexOf("@media (prefers-color-scheme: dark)")));
    const edDarkStart = edTheme.indexOf("@media (prefers-color-scheme: dark)");
    const edDark = { ...edLight, ...edRead(edTheme.slice(edDarkStart, edTheme.indexOf("}\n}", edDarkStart))) };
    for (const [scheme, shellVals, edVals] of [
      ["light", light, edLight],
      ["dark", dark, edDark],
    ] as const) {
      expect([scheme, edVals["warn-ink"]]).toEqual([scheme, shellVals["draft-ink"]]);
      expect(contrast(edVals["warn-ink"]!, edVals["warn-bg"]!)).toBeGreaterThanOrEqual(4.5);
    }

    // Blend translucent button fills over every surface they stand on (UX4).
    const blendHex = (fgHex: string, bgHex: string, alpha: number) => {
      const ch = (h: string, at: number) => parseInt(h.slice(at, at + 2), 16);
      const hex2 = (n: number) => Math.round(n).toString(16).padStart(2, "0");
      return `#${hex2(ch(fgHex, 1) * alpha + ch(bgHex, 1) * (1 - alpha))}${hex2(ch(fgHex, 3) * alpha + ch(bgHex, 3) * (1 - alpha))}${hex2(ch(fgHex, 5) * alpha + ch(bgHex, 5) * (1 - alpha))}`;
    };
    const parseMixPct = (val: string): number => {
      const m = /color-mix\(in srgb,\s*var\(--ink\)\s+(\d+(?:\.\d+)?)%,\s*transparent\)/.exec(val);
      expect(m, val).not.toBeNull();
      return Number(m![1]) / 100;
    };
    const surfaces = ["pane", "ground", "raised", "side", "sheet-group", "notice", "notice-failure"] as const;
    const blendShort: string[] = [];
    for (const [scheme, vals] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      for (const s of surfaces) {
        const bg = vals[s]!;
        const restQuiet = contrast(vals["accent-ink"]!, bg);
        if (!(restQuiet >= 4.5)) blendShort.push(`${scheme}: quiet accent-ink on ${s} is ${restQuiet.toFixed(2)}`);
        for (const tok of ["btn-fill", "btn-hover", "btn-active"] as const) {
          const blended = blendHex(vals["ink"]!, bg, parseMixPct(vals[tok]!));
          const ratio = contrast(vals["ink"]!, blended);
          if (!(ratio >= 4.5)) blendShort.push(`${scheme}: ink on ${tok}/${s} is ${ratio.toFixed(2)}`);
        }
      }
      // Exact radius and hairline shadow tokens (UX7).
      expect([scheme, vals["radius-control"], vals["radius-small"], vals["radius"], vals["radius-large"]]).toEqual([
        scheme,
        "0.25rem",
        "0.375rem",
        "0.5rem",
        "0.75rem",
      ]);
      const expectedShadows =
        scheme === "light"
          ? {
              shadow: "0 0.25rem 1rem rgb(0 0 0 / 0.10), 0 0 0 var(--hairline) var(--line)",
              "shadow-menu": "0 0.125rem 0.5rem rgb(0 0 0 / 0.08), 0 0 0 var(--hairline) var(--line)",
            }
          : {
              shadow: "0 0.25rem 1rem rgb(0 0 0 / 0.36), 0 0 0 var(--hairline) var(--line)",
              "shadow-menu": "0 0.125rem 0.5rem rgb(0 0 0 / 0.30), 0 0 0 var(--hairline) var(--line)",
            };
      expect([scheme, vals["shadow"], vals["shadow-menu"]]).toEqual([
        scheme,
        expectedShadows.shadow,
        expectedShadows["shadow-menu"],
      ]);
    }
    expect(blendShort).toEqual([]);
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
      const raw = readFileSync(file, "utf8");
      const text = file.endsWith(`${sep}focus.css`) ? raw.replace(/:root\s*\{[^}]*\}/g, "") : raw;
      for (const [n, line] of text.split("\n").entries()) {
        if (/#[0-9a-fA-F]{3,8}\b(?![\w-])/.test(line.replace(/aria-[a-z]+|#atom|href="#/g, "")) || /\b(rgb|rgba|hsl|hsla)\(/.test(line) || /\b(?![01]px)\d+(\.\d+)?px\b/.test(line)) {
          found.push(`${file.slice(SHELL.length + 1)}:${n + 1}: ${line.trim()}`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  test("UX7 no rule in src/shell/views/*.css with .button overrides border, border-radius, font-weight, or box-shadow", () => {
    const viewsDir = join(SHELL, "views");
    const bad: string[] = [];
    const propRe = /(?:^|;)\s*(border|border-radius|font-weight|box-shadow)\s*:/gi;
    for (const name of readdirSync(viewsDir).filter(f => f.endsWith(".css")).sort()) {
      const css = readFileSync(join(viewsDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const sel = m[1]!.trim();
        if (!sel.includes(".button")) continue;
        const body = m[2]!;
        for (const pm of body.matchAll(propRe)) {
          bad.push(`${name}: ${sel.replace(/\s+/g, " ")} sets ${pm[1]}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("UX22 no stylesheet of a view sets padding on an ld- or list-detail pane", () => {
    const viewsDir = join(SHELL, "views");
    const bad: string[] = [];
    for (const name of readdirSync(viewsDir).filter(f => f.endsWith(".css")).sort()) {
      const css = readFileSync(join(viewsDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const sel = m[1]!.trim();
        const body = m[2]!;
        if (/(?:\.ld-[\w-]*pane|\.[a-z0-9-]+-(?:list|detail)-pane)(?![\w-])/.test(sel) && /\bpadding(?:-[a-z-]+)?\s*:/.test(body)) {
          bad.push(`${name}: ${sel.replace(/\s+/g, " ")}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("UX7 every class used by src/shell/ui/ is styled by ui/ CSS, and icon sizes live in components.css", () => {
    const readCss = (dir: string) =>
      readdirSync(dir)
        .filter(f => f.endsWith(".css"))
        .map(f => readFileSync(join(dir, f), "utf8"))
        .join("\n");
    const uiDir = join(SHELL, "ui");
    const viewsDir = join(SHELL, "views");
    const uiCss = readCss(uiDir);
    const entryComponentsCss = readFileSync(join(uiDir, "components.css"), "utf8");
    const viewFilesCss = readdirSync(viewsDir)
      .filter(f => f.endsWith(".css"))
      .map(f => ({ name: f, text: readFileSync(join(viewsDir, f), "utf8") }));
    const ignore = new Set([
      "true", "false", "null", "undefined", "const", "let", "class", "small", "large", "none",
      "auto", "open", "active", "kind", "tone", "quiet", "plain", "danger", "primary", "focus",
      "selected", "checked",
    ]);
    const uiClasses = new Set<string>();
    const addTokens = (raw: string, out = uiClasses) => {
      for (const tok of raw.split(/[^a-zA-Z0-9_-]+/)) {
        if (/^[a-z][a-z0-9-]*$/.test(tok) && !ignore.has(tok) && !tok.endsWith("-")) out.add(tok);
      }
    };
    const collectClasses = (src: string, out: Set<string>) => {
      for (const m of src.matchAll(/\b(?:class(?:Name)?=(?:"([^"]+)"|\{`([^`]+)`\}|\{([^}]+)\})|(?:cls|baseClass)\s*=\s*(?:[^;\n]*))/g)) {
        const segment = m[1] ?? m[2] ?? m[3] ?? m[0];
        if (m[1] !== undefined) addTokens(m[1], out);
        else {
          for (const lit of segment.matchAll(/["'`]([^"'`]*)["'`]/g)) addTokens(lit[1]!.replace(/\$\{[^}]*\}/g, " "), out);
        }
      }
    };
    for (const f of readdirSync(uiDir).filter(name => /\.(ts|tsx)$/.test(name))) {
      collectClasses(readFileSync(join(uiDir, f), "utf8"), uiClasses);
    }
    for (const kind of ["protected", "folder", "markdown", "data", "text", "document"]) uiClasses.add(`atom-kind-${kind}`);
    const leaked: string[] = [];
    for (const cls of [...uiClasses].sort()) {
      const re = new RegExp(`\\.${cls}(?![a-zA-Z0-9_-])`);
      if (!re.test(uiCss)) {
        const where = viewFilesCss.filter(v => re.test(v.text)).map(v => v.name);
        if (where.length > 0) leaked.push(`${cls} (only in views/${where.join(", views/")})`);
      }
    }
    expect(leaked).toEqual([]);

    // Every sign class in ui/icons.tsx must be styled in the entry stylesheet ui/components.css before any view CSS loads.
    const iconClasses = new Set<string>();
    collectClasses(readFileSync(join(uiDir, "icons.tsx"), "utf8"), iconClasses);
    const missingIcons: string[] = [];
    for (const cls of [...iconClasses].sort()) {
      if (!new RegExp(`\\.${cls}(?![a-zA-Z0-9_-])`).test(entryComponentsCss)) missingIcons.push(cls);
    }
    if (!/\.atom-kind-icon\.large(?![a-zA-Z0-9_-])/.test(entryComponentsCss)) missingIcons.push("atom-kind-icon.large");
    expect(missingIcons).toEqual([]);
  });

  test("UX7 every lazy view or sheet whose imports reach shared UI or sheet parts includes its lazy stylesheet", () => {
    const viewsDir = join(SHELL, "views");
    const requiredCss: Array<[string, string]> = [
      [join(SHELL, "ui", "sheet.tsx"), "sheetCss"],
      [join(SHELL, "ui", "badge.tsx"), "badgeCss"],
      [join(SHELL, "ui", "crumbs.tsx"), "crumbsCss"],
      [join(SHELL, "ui", "field.tsx"), "fieldCss"],
      [join(SHELL, "ui", "draft-bar.tsx"), "draftBarCss"],
      [join(SHELL, "ui", "key-value.tsx"), "keyValueCss"],
      [join(SHELL, "ui", "empty-view.tsx"), "emptyViewCss"],
      [join(SHELL, "ui", "form-controls.tsx"), "formControlsCss"],
      [join(SHELL, "ui", "form-controls.tsx"), "fieldCss"],
      [join(SHELL, "ui", "row.tsx"), "partsCss"],
      [join(SHELL, "ui", "segmented.tsx"), "partsCss"],
      [join(SHELL, "ui", "action-menu.tsx"), "actionMenuCss"],
      [join(SHELL, "ui", "selection-bar.tsx"), "selectionBarCss"],
      [join(SHELL, "ui", "split.tsx"), "splitCss"],
      [join(SHELL, "ui", "undo-toast.tsx"), "undoToastCss"],
      [join(SHELL, "views", "new-file-sheet.tsx"), "newFileSheetCss"],
      [join(SHELL, "ui", "list-detail.tsx"), "listDetailCss"],
    ];

    const resolveRel = (fromFile: string, spec: string): string | null => {
      if (!spec.startsWith(".")) return null;
      const base = join(fromFile, "..", spec);
      for (const candidate of [base, `${base}.tsx`, `${base}.ts`, join(base, "index.tsx"), join(base, "index.ts")]) {
        try {
          if (readFileSync(candidate, "utf8").length >= 0) return candidate;
        } catch {}
      }
      return null;
    };

    const reaches = (entryFile: string): Set<string> => {
      const seen = new Set<string>();
      const stack = [entryFile];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (seen.has(cur) || !cur.startsWith(SHELL)) continue;
        seen.add(cur);
        const text = readFileSync(cur, "utf8");
        for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g)) {
          const spec = m[1]!;
          if (spec.endsWith(".css") || spec.endsWith(".svg")) continue;
          const next = resolveRel(cur, spec);
          if (next && !seen.has(next)) stack.push(next);
        }
      }
      return seen;
    };

    const entries: Array<{ source: string; target: string; styles: string[] }> = [];
    // Parse `const <name> = [a, b, ...];` style groups and `lazyView(..., () => import("./foo")..., [a, b, ...])` in shell.tsx.
    const shellFile = join(viewsDir, "shell.tsx");
    const shellSrc = readFileSync(shellFile, "utf8");
    const styleGroups = new Map<string, string[]>();
    for (const gm of shellSrc.matchAll(/const\s+(\w+Css)\s*=\s*\[([^\]]*)\]/g)) {
      styleGroups.set(gm[1]!, gm[2]!.split(",").map(s => s.trim()).filter(Boolean));
    }
    const expandStyles = (raw: string): string[] =>
      raw
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
        .flatMap(tok => (tok.startsWith("...") ? (styleGroups.get(tok.slice(3)) ?? []) : [tok]));
    for (const m of shellSrc.matchAll(/const\s+\w+\s*=\s*lazyView[\s\S]*?import\(["'](\.[^"']+)["']\)[\s\S]*?,\s*\[([^\]]*)\]/g)) {
      const target = resolveRel(shellFile, m[1]!);
      if (target) entries.push({ source: "shell.tsx", target, styles: expandStyles(m[2]!) });
    }
    // Parse `Promise.all([import("./foo"), ensureCss(a, b, ...)])` and `lazyPart({ load: () => import("./foo")..., styles: [a, b, ...] })` in home-sheets.tsx and home.tsx.
    for (const fileName of ["home-sheets.tsx", "home.tsx"]) {
      const filePath = join(viewsDir, fileName);
      const src = readFileSync(filePath, "utf8");
      for (const m of src.matchAll(/import\(["'](\.[^"']+)["']\)\s*,\s*ensureCss\(([^)]*)\)/g)) {
        const target = resolveRel(filePath, m[1]!);
        if (target) entries.push({ source: fileName, target, styles: m[2]!.split(",").map(s => s.trim()).filter(Boolean) });
      }
      for (const m of src.matchAll(/const\s+\w+\s*=\s*lazyPart[\s\S]*?import\(["'](\.[^"']+)["']\)[\s\S]*?styles:\s*\[([^\]]*)\]/g)) {
        const target = resolveRel(filePath, m[1]!);
        if (target) entries.push({ source: fileName, target, styles: m[2]!.split(",").map(s => s.trim()).filter(Boolean) });
      }
    }

    expect(entries.length).toBeGreaterThanOrEqual(15);
    const missing: string[] = [];
    for (const e of entries) {
      const graph = reaches(e.target);
      const label = `${e.source} -> ${e.target.slice(SHELL.length + 1)}`;
      for (const [targetFile, cssName] of requiredCss) {
        // SH4: Home and home-away.tsx draw plain rows only (held below), whose rules are in components.css; parts.css has the states.
        if (cssName === "partsCss" && e.target.endsWith(join("views", "home-away.tsx")) && targetFile.endsWith(join("ui", "row.tsx"))) continue;
        if (graph.has(targetFile) && !e.styles.includes(cssName)) missing.push(`${label} missing ${cssName}`);
      }
    }
    expect(missing).toEqual([]);

    // A state of a row (checked, disabled, action...) on Home would be drawn without its look: parts.css is not loaded there.
    const plain = ["key", "id", "liveId", "title", "detail", "below", "chevron", "icon", "tabIndex", "onClick"];
    for (const name of ["home.tsx", "home-away.tsx"]) {
      const src = readFileSync(join(viewsDir, name), "utf8");
      const rows = [...src.matchAll(/^( *)<Row\n([\s\S]*?)\n\1\/>/gm)];
      expect([name, rows.length]).toEqual([name, [...src.matchAll(/<Row\b/g)].length]);
      expect(rows.length).toBeGreaterThan(0);
      for (const [, indent, body] of rows) {
        const props = body!.split("\n").filter(l => l.startsWith(`${indent}  `) && l[indent!.length + 2] !== " ").map(l => /^ *([\w.{]+)/.exec(l)?.[1]);
        expect([name, props.filter(p => p !== undefined && !plain.includes(p))]).toEqual([name, []]);
      }
    }
  });

  test("UX7 shared parts in src/shell/ui/ never import from src/shell/views/ or domain modules", () => {
    const uiDir = join(SHELL, "ui");
    const viewsDir = resolve(SHELL, "views");
    const forbiddenDomainRe = /^(atoms-.*|names|kinds|changing.*|first-level)(\.(ts|tsx))?$/;
    const violations: string[] = [];
    const importRe = /(?:from\s+|import\s*\(\s*|^\s*import\s+)["'](\.[^"']+)["']/gm;
    for (const name of readdirSync(uiDir).filter(f => /\.(ts|tsx)$/.test(f)).sort()) {
      const file = join(uiDir, name);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(importRe)) {
        const spec = m[1]!;
        const target = resolve(dirname(file), spec);
        if (target === viewsDir || target.startsWith(viewsDir + sep)) {
          violations.push(`ui/${name} imports ${spec}`);
        } else if (dirname(target) === SHELL) {
          const base = target.slice(SHELL.length + 1);
          if (forbiddenDomainRe.test(base)) violations.push(`ui/${name} imports domain module ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("UX7 raw <button> count in src/shell/views/ may only go down", () => {
    const viewsDir = join(SHELL, "views");
    const allowlist: Record<string, { count: number; reason: string }> = {
      "activity-agents.tsx": { count: 1, reason: "rows" },
      "activity-run-detail.tsx": { count: 1, reason: "inside-row link moved from activity.tsx" },
      "activity.tsx": { count: 1, reason: "filter reset" },
      "ask-row.tsx": { count: 1, reason: "rows" },
      "atoms-chrome.tsx": { count: 5, reason: "bars" },
      "atoms-columns.tsx": { count: 4, reason: "rows" },
      "atoms-content.tsx": { count: 3, reason: "bars and open-surface prev/next" },
      "atoms-explorer.tsx": { count: 2, reason: "rows and tree toggle" },
      "atoms-list.tsx": { count: 3, reason: "sortable column headers" },
      "atoms-menu.tsx": { count: 1, reason: "Move sheet Back trigger" },
      "atoms-phone.tsx": { count: 7, reason: "rows and phone bars" },
      "changes.tsx": { count: 1, reason: "move-sheet back trigger" },
      "inspector.tsx": { count: 1, reason: "inside-row link" },
      "vault-sheets.tsx": { count: 1, reason: "Show/Hide of a field" },
      "you.tsx": { count: 4, reason: "rows and disclosure buttons" },
    };
    const errors: string[] = [];
    const seen = new Set<string>();
    for (const name of readdirSync(viewsDir).filter(f => f.endsWith(".tsx")).sort()) {
      const text = readFileSync(join(viewsDir, name), "utf8");
      const actual = (text.match(/<button\b/g) ?? []).length;
      if (actual === 0) continue;
      seen.add(name);
      const entry = allowlist[name];
      if (!entry) {
        errors.push(`${name}: ${actual} raw <button> (expected 0) — use Button, IconButton, Row or a part of ui/`);
      } else if (actual > entry.count) {
        errors.push(`${name}: ${actual} raw <button> (limit ${entry.count}) — use Button, IconButton, Row or a part of ui/`);
      } else if (actual < entry.count) {
        errors.push(`${name}: ${actual} raw <button> (limit ${entry.count}) — lower the number in the list`);
      }
    }
    for (const [name, entry] of Object.entries(allowlist)) {
      if (!seen.has(name)) {
        errors.push(`${name}: 0 raw <button> (limit ${entry.count}) — lower the number in the list`);
      }
    }
    expect(errors).toEqual([]);
  });

  test("UX2 built-in editor selects 0.9375rem by fine pointer and hover without a width condition", () => {
    for (const rel of ["apps/editor/theme.ts", "apps/editor/styles.ts", "apps/editor/edit.ts"]) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      const matches = [...text.matchAll(/@media\s+([^{]+)\{([\s\S]*?)\n\}/g)];
      const fineBlocks = matches.filter(m => m[1]!.includes("(hover: hover)") && m[1]!.includes("(pointer: fine)"));
      expect(fineBlocks.length, rel).toBeGreaterThanOrEqual(1);
      for (const block of fineBlocks) {
        expect(block[1]!, rel).not.toMatch(/width/i);
      }
      expect(
        fineBlocks.some(block => /font-size:\s*0\.9375rem\s*;/.test(block[2]!)),
        `${rel} fine-pointer @media block sets font-size: 0.9375rem`,
      ).toBe(true);
    }
  });

  test("FL15 UX7 built-in editor shares the shell's token values, imports nothing from src/shell, and keeps syntax colours at AA contrast", () => {
    const parseCssVars = (css: string): { light: Record<string, string>; dark: Record<string, string>; fine: Record<string, string> } => {
      const read = (block: string) =>
        Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]));
      const firstMedia = css.indexOf("@media");
      const light = read(firstMedia >= 0 ? css.slice(0, firstMedia) : css);
      const darkAt = css.indexOf("prefers-color-scheme: dark");
      const darkSlice = darkAt >= 0 ? css.slice(darkAt) : "";
      const dark = darkSlice ? read(darkSlice.slice(0, darkSlice.indexOf("}\n}"))) : {};
      const fineMatch = css.match(/@media\s+\(hover:\s*hover\)\s+and\s+\(pointer:\s*fine\)\s*\{([\s\S]*?)\n\}/);
      const fine = fineMatch ? read(fineMatch[1]!) : {};
      return { light, dark, fine };
    };
    const shell = parseCssVars(readFileSync(join(SHELL, "ui", "tokens.css"), "utf8"));
    const editorSrc = readFileSync(join(ROOT, "apps/editor/theme.ts"), "utf8");
    const editorCss = editorSrc.slice(editorSrc.indexOf("`") + 1, editorSrc.lastIndexOf("`"));
    const editor = parseCssVars(editorCss);
    const shellDark = { ...shell.light, ...shell.dark };
    const editorDark = { ...editor.light, ...editor.dark };

    // Pairwise mapping: [editor var, shell var]. Every :root token in apps/editor/theme.ts must
    // appear here or in EDITOR_ONLY_TOKENS with a reason so new unshared tokens cannot slip in.
    const shared: ReadonlyArray<readonly [string, string]> = [
      ["bg", "pane"],
      ["surface", "tile-bg"],
      ["surface-2", "selected"],
      ["raised", "raised"],
      ["side", "side"],
      ["segment-on", "segment-on"],
      ["border", "line"],
      ["control-border", "control-off"],
      ["ink", "ink"],
      ["muted", "soft"],
      ["accent", "accent"],
      ["on-accent", "on-accent"],
      ["accent-ink", "accent-ink"],
      ["focus", "focus"],
      ["focus-ring", "focus-ring"],
      ["danger", "danger"],
      ["danger-bg", "notice-failure"],
      ["danger-ink", "danger"],
      ["warn-bg", "notice-warning"],
      ["warn-border", "draft-ink"],
      ["warn-ink", "draft-ink"],
      ["btn-fill", "btn-fill"],
      ["btn-hover", "btn-hover"],
      ["btn-active", "btn-active"],
      ["btn-primary-hover", "btn-primary-hover"],
      ["btn-primary-active", "btn-primary-active"],
      ["btn-danger", "btn-danger"],
      ["btn-danger-hover", "btn-danger-hover"],
      ["btn-danger-active", "btn-danger-active"],
      ["disabled", "disabled"],
      ["scrim", "scrim"],
      ["hairline", "hairline"],
      ["shadow-menu", "shadow-menu"],
      ["radius-control", "radius-control"],
      ["radius-small", "radius-small"],
      ["radius", "radius"],
      ["font-ui", "font"],
      ["font-mono", "mono"],
      ["quick", "quick"],
      ["ease", "ease"],
    ];
    const EDITOR_ONLY_TOKENS: Record<string, string> = {
      sel: "code editor selection highlight",
      "tok-key": "syntax highlighting token",
      "tok-str": "syntax highlighting token",
      "tok-num": "syntax highlighting token",
      "tok-bool": "syntax highlighting token",
      "tok-null": "syntax highlighting token",
      "tok-comment": "syntax highlighting token",
      "tok-punct": "syntax highlighting token",
    };

    const mapped = new Set(shared.map(([edKey]) => edKey));
    const allRootVars = [...editorCss.matchAll(/:root\s*\{([^}]*)\}/g)].flatMap(m =>
      [...m[1]!.matchAll(/--([a-z0-9-]+):\s*[^;]+;/g)].map(v => v[1]!),
    );
    const allEditorVars = new Set([...Object.keys(editor.light), ...Object.keys(editor.dark), ...Object.keys(editor.fine), ...allRootVars]);
    const unmapped = [...allEditorVars].filter(k => !mapped.has(k) && !(k in EDITOR_ONLY_TOKENS)).sort();
    expect(unmapped, "Every editor :root token must be mapped to a shell token or listed in EDITOR_ONLY_TOKENS").toEqual([]);

    const normalize = (v: string) => v.replace(/var\(--border\)/g, "var(--line)");
    for (const [edKey, shKey] of shared) {
      expect(editor.light[edKey], `editor light --${edKey} defined`).toBeDefined();
      expect(shell.light[shKey], `shell light --${shKey} defined`).toBeDefined();
      expect(editorDark[edKey], `editor dark --${edKey} defined`).toBeDefined();
      expect(shellDark[shKey], `shell dark --${shKey} defined`).toBeDefined();
      expect([`light:${edKey}`, normalize(editor.light[edKey]!)]).toEqual([`light:${edKey}`, normalize(shell.light[shKey]!)]);
      expect([`dark:${edKey}`, normalize(editorDark[edKey]!)]).toEqual([`dark:${edKey}`, normalize(shellDark[shKey]!)]);
    }

    // Fine-pointer density sizes and touch target match tokens.css @media (hover: hover) and (pointer: fine).
    expect(shell.light.touch).toBe("2.75rem");
    expect(shell.fine["btn-height"]).toBe("2.25rem");
    expect(shell.fine["toolbar-control"]).toBe("2rem");
    expect(shell.fine["row-tree"]).toBe("1.875rem");
    expect(shell.fine["text-control"]).toBe("0.875rem");
    const fineBlock = editorCss.match(/@media\s+\(hover:\s*hover\)\s+and\s+\(pointer:\s*fine\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(editorCss).toContain(`min-height: ${shell.light.touch};`);
    expect(fineBlock).toContain(`min-height: ${shell.fine["btn-height"]};`);
    expect(fineBlock).toContain(`min-height: ${shell.fine["toolbar-control"]};`);
    expect(fineBlock).toContain(`min-height: ${shell.fine["row-tree"]};`);
    expect(fineBlock).toContain(`font-size: ${shell.fine["text-control"]};`);
    expect(fineBlock).toContain(`font-size: ${shell.light["text-body"] === "1.0625rem" ? "0.9375rem" : shell.light["text-body"]};`);

    // Zero imports (static, bare, or dynamic) from src/shell anywhere inside apps/editor/.
    const editorDir = join(ROOT, "apps/editor");
    for (const name of readdirSync(editorDir).filter(f => /\.(ts|tsx|js)$/.test(f))) {
      const txt = readFileSync(join(editorDir, name), "utf8");
      expect(txt, `apps/editor/${name}`).not.toMatch(/(?:from|import\s*\(|^\s*import)\s*["'][^"']*src\/shell/m);
    }

    // Syntax --tok-* colours stay >= 4.5:1 on both --bg and --surface in light and dark schemes.
    const tokKeys = ["tok-key", "tok-str", "tok-num", "tok-bool", "tok-null", "tok-comment", "tok-punct"];
    for (const [schemeName, map] of [["light", editor.light], ["dark", editorDark]] as const) {
      for (const tk of tokKeys) {
        for (const ground of ["bg", "surface"] as const) {
          expect(contrast(map[tk]!, map[ground]!), `${schemeName} ${tk} on ${ground}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

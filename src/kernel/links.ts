// GR1, GR2, GR3: Markdown wiki-link and path-link extractor built on `Bun.markdown.html`
// (`wikiLinks`, `noHtmlBlocks`, `noHtmlSpans`) with pre-parse guards in `./links-guard`.
// Note: Bun documents `Bun.markdown` as unstable (bun.com/docs/runtime/markdown); whoever bumps
// `.bun-version` must re-read that page — the pinned sample hash in `links.test.ts` flags drift.

import { FOLDING, fold } from "./fold";
import { guardMarkdownInput } from "./links-guard";

/** GR1: maximum unique link anchors kept per note; link 501 and beyond stay plain text. */
export const LINK_MAX_PER_NOTE = 500;

/** GR1: maximum UTF-8 byte length of a folded `anchor_key`. */
export const LINK_KEY_MAX_BYTES = 255;

/** Upper bound on raw destination UTF-16 code units before rejecting a target. */
const DEST_RAW_MAX = 4096;

/** Pre-`fold` UTF-16 length guard so quadratic Unicode NFC cannot run on huge combining-mark runs. */
const TARGET_PREFOLD_MAX = 512;

export type ParsedLinkKind = "wiki" | "markdown";

export interface ParsedLink {
  /** Folded written target stored as `anchor_key` (`<= 255` UTF-8 bytes). */
  readonly key: string;
  /** Trimmed written target (percent-decoded for Markdown links; alias removed for `[[Name|Display]]`). */
  readonly target: string;
  /** True when `target` contains `/`, or is `.` or `..` (resolved relative to the note's folder; never woken by name). */
  readonly isPath: boolean;
  /** Source link syntax. */
  readonly kind: ParsedLinkKind;
}

export interface ExtractLinksOptions {
  /** Maximum unique links to return (default `LINK_MAX_PER_NOTE`). */
  limit?: number;
  /** When true, unclosed top-of-file YAML front matter skips to the end of the text, matching `parseMarkdownHeadings`. */
  truncated?: boolean;
}

const MD_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WIKI_SCHEME_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|mailto:)/i;
const PCT_RUN_RE = /(?:%[0-9A-Fa-f]{2})+/g;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HTML_ENTITY_RE = /&(?:#x([0-9A-Fa-f]+)|#([0-9]+)|([A-Za-z]+));/g;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const utf8 = new TextEncoder();

/** Decodes HTML attribute entities in a single pass (never double-unescapes). */
function unescapeHtmlAttr(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(HTML_ENTITY_RE, (full, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? full;
    const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return "\u0001";
    }
    return String.fromCodePoint(cp);
  });
}

/** Splits a wiki-link body on its first `|` separator (for direct `normalizeLinkTarget` callers). */
function splitWikiAlias(raw: string): string {
  const pipe = raw.indexOf("|");
  if (pipe < 0) return raw;
  return pipe > 0 && raw.charCodeAt(pipe - 1) === 92 ? raw.slice(0, pipe - 1) : raw.slice(0, pipe);
}

/** Rejects empty path segments (`a//b`, `plans/`, `/a/`, `//a`, `/`). Leading `/` in `/a/b` is kept so GR2 leaves it unresolved. */
function hasEmptyPathStep(path: string): boolean {
  const parts = path.split("/");
  if (parts.length <= 1) return false;
  let allEmpty = true;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (seg.length > 0) allEmpty = false;
    else if (i >= 1) return true;
  }
  return allEmpty;
}

/**
 * GR1, GR2: decodes a Markdown destination (Bun has already undone backslash escapes and HTML
 * character references): cut at first `#`/`?` (by caller), split on `/`, reject empty path steps,
 * then percent-decode valid hex runs per segment (`%ZZ` stays literal; invalid UTF-8, decoded `/`,
 * or control chars reject the whole link).
 */
function decodeMarkdownDestination(raw: string): string | null {
  if (raw.length === 0 || hasEmptyPathStep(raw)) return null;
  const parts = raw.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let seg = parts[i]!;
    if (seg.includes("%")) {
      let failed = false;
      seg = seg.replace(PCT_RUN_RE, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          failed = true;
          return run;
        }
      });
      if (failed || seg.includes("/")) return null;
    }
    if (CONTROL_CHAR_RE.test(seg)) return null;
    out.push(seg);
  }
  return out.join("/").trim();
}

/**
 * GR1, GR2: normalizes a link target into `{ key, target, isPath }`, or returns `null` for empty,
 * external, fragment-only, empty-step, lone-surrogate, control-containing, or overlong targets.
 * For `"markdown"`, expects Bun's already-decoded `href` (backslash escapes and HTML entities
 * already undone).
 */
export function normalizeLinkTarget(rawTarget: string, kind: ParsedLinkKind): Omit<ParsedLink, "kind"> | null {
  if (rawTarget.length > DEST_RAW_MAX) return null;
  let target = rawTarget.trim();
  if (target.length === 0) return null;

  if (kind === "markdown") {
    if (target.startsWith("<") && target.endsWith(">") && target.length >= 2) {
      target = target.slice(1, -1).trim();
    }
    if (target.length === 0 || target.startsWith("#") || target.startsWith("?") || target.startsWith("//")) return null;
    if (MD_SCHEME_RE.test(target)) return null;
    const hash = target.indexOf("#");
    const q = target.indexOf("?");
    let cut = target.length;
    if (hash >= 0 && hash < cut) cut = hash;
    if (q >= 0 && q < cut) cut = q;
    const stripped = target.slice(0, cut);
    if (stripped.length === 0) return null;
    const decoded = decodeMarkdownDestination(stripped);
    if (decoded === null) return null;
    target = decoded;
  } else {
    target = splitWikiAlias(target).trim();
    // Outside GFM tables, Bun leaves the backslash from `[[Plan\|the plan]]` at the end of `data-target`.
    if (target.endsWith("\\")) target = target.slice(0, -1).trim();
    if (target.length === 0 || target.startsWith("#") || target.startsWith("//")) return null;
    if (WIKI_SCHEME_RE.test(target)) return null;
    const hash = target.indexOf("#");
    if (hash >= 0) target = target.slice(0, hash).trim();
    if (target.includes("/") && hasEmptyPathStep(target)) return null;
  }

  if (target.length === 0) return null;
  if (target.includes("\n") || target.includes("\r") || CONTROL_CHAR_RE.test(target)) return null;
  // Reject lone UTF-16 surrogates so two distinct invalid strings never collapse to one SQLite key.
  if (!target.isWellFormed()) return null;
  // Guard length before `fold()` so quadratic NFC cannot run on huge combining-mark runs.
  if (target.length > TARGET_PREFOLD_MAX) return null;

  const isPath = target.includes("/") || target === "." || target === "..";
  const key = fold(target);
  if (key.length === 0 || utf8.encode(key).byteLength > LINK_KEY_MAX_BYTES) return null;
  return { key, target, isPath };
}

/**
 * Strips optional BOM and top-of-file YAML front matter (`---`..`---`/`...`), matching
 * `parseMarkdownHeadings` in `src/kernel/text.ts`: unclosed front matter stays ordinary text
 * unless `truncated === true`.
 */
export function stripFrontmatter(text: string, truncated: boolean): string {
  const len = text.length;
  const pos = text.startsWith("\uFEFF") ? 1 : 0;
  if (!text.startsWith("---\n", pos) && !text.startsWith("---\r\n", pos)) return pos === 0 ? text : text.slice(pos);
  const openLen = text[pos + 3] === "\r" ? 5 : 4;
  let scan = pos + openLen;
  while (scan <= len) {
    const nl = text.indexOf("\n", scan);
    const lineEnd = nl === -1 ? len : nl;
    const rawEnd = lineEnd > scan && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    const line = text.slice(scan, rawEnd);
    if (line === "---" || line === "...") {
      return nl === -1 ? "" : text.slice(nl + 1);
    }
    if (nl === -1) break;
    scan = nl + 1;
  }
  return truncated ? "" : text.slice(pos);
}

const A_HREF_PREFIX = 'a href="';
const WIKI_PREFIX = 'x-wikilink data-target="';

/**
 * GR1, GR2: extracts up to `LINK_MAX_PER_NOTE` (`500`) unique links from Markdown text:
 * strip front matter -> guard -> parse with `Bun.markdown.html` -> read tags -> normalize.
 * Deduplicated by folded `anchor_key` in first-occurrence order.
 */
export function extractLinks(text: string, options?: ExtractLinksOptions): ParsedLink[] {
  const limit = options?.limit ?? LINK_MAX_PER_NOTE;
  const truncated = options?.truncated ?? false;
  if (text.length === 0 || limit <= 0) return [];

  let body = stripFrontmatter(text, truncated);
  if (body.length === 0) return [];

  // Replace lone UTF-16 surrogates with SOH so Bun does not turn them into U+FFFD before validation.
  if (!body.isWellFormed()) body = body.replace(LONE_SURROGATE_RE, "\u0001");

  const guarded = guardMarkdownInput(body);
  const html = Bun.markdown.html(guarded.text, {
    wikiLinks: true,
    noHtmlBlocks: true,
    noHtmlSpans: true,
    tables: guarded.tables,
  });

  const out: ParsedLink[] = [];
  const seen = new Set<string>();
  const add = (rawAttr: string, kind: ParsedLinkKind): void => {
    if (out.length >= limit) return;
    let value = unescapeHtmlAttr(rawAttr);
    if (kind === "wiki" && guarded.wikiTokenPrefix !== null && value.startsWith(guarded.wikiTokenPrefix)) {
      const restored = guarded.wikiTargets?.get(value);
      if (restored === undefined) return;
      value = restored;
    }
    const norm = normalizeLinkTarget(value, kind);
    if (norm === null) return;
    let finalNorm = norm;
    // Restore swapped wiki tokens if one ended up inside a Markdown destination (after percent-decoding).
    if (kind === "markdown" && guarded.wikiTokenPrefix !== null && norm.target.includes(guarded.wikiTokenPrefix)) {
      let unknown = false;
      const re = new RegExp(`${guarded.wikiTokenPrefix}\\d+`, "g");
      const restoredTarget = norm.target.replace(re, (tok) => {
        const orig = guarded.wikiTargets?.get(tok);
        if (orig === undefined) {
          unknown = true;
          return tok;
        }
        return orig;
      });
      if (unknown || !restoredTarget.isWellFormed() || restoredTarget.length > TARGET_PREFOLD_MAX) return;
      const restoredKey = fold(restoredTarget);
      if (restoredKey.length === 0 || utf8.encode(restoredKey).byteLength > LINK_KEY_MAX_BYTES) return;
      finalNorm = {
        key: restoredKey,
        target: restoredTarget,
        isPath: restoredTarget.includes("/") || restoredTarget === "." || restoredTarget === "..",
      };
    }
    if (seen.has(finalNorm.key)) return;
    seen.add(finalNorm.key);
    out.push({ ...finalNorm, kind });
  };

  let p = 0;
  while (p < html.length && out.length < limit) {
    const lt = html.indexOf("<", p);
    if (lt < 0) break;
    if (html.startsWith(A_HREF_PREFIX, lt + 1)) {
      const valStart = lt + 1 + A_HREF_PREFIX.length;
      const valEnd = html.indexOf('"', valStart);
      if (valEnd < 0) break;
      add(html.slice(valStart, valEnd), "markdown");
      p = valEnd + 1;
      continue;
    }
    if (html.startsWith(WIKI_PREFIX, lt + 1)) {
      const valStart = lt + 1 + WIKI_PREFIX.length;
      const valEnd = html.indexOf('"', valStart);
      if (valEnd < 0) break;
      add(html.slice(valStart, valEnd), "wiki");
      p = valEnd + 1;
      continue;
    }
    p = lt + 1;
  }
  return out;
}

/**
 * GR3: fixed representative samples hashed (with `FOLDING`, never `Bun.version`) into
 * `LINK_PARSER_FINGERPRINT` so a Bun update triggers a link sweep only when parsed output changes.
 */
export const LINK_FINGERPRINT_SAMPLES: readonly string[] = [
  "[[Plan]]",
  "[[Roadmap|Q2 Plan]]",
  "[[Plan\\|the plan]]",
  "[[Notes#Summary]]",
  "![[Diagram]]",
  "[[[Nested]]]",
  "[[Re: budget]]",
  "[[https://example.com]]",
  "[[mailto:hi@example.com]]",
  "[[  ]]",
  `[[a${"b".repeat(99)}]]`,
  `[[a${"b".repeat(100)}]]`,
  `[[${"Ş".repeat(57)}]]`,
  "[Doc](Plan.md)",
  "[Rel](../plans/My%20Plan.md)",
  "[Angle](<../folder/A B.md>)",
  '[DQuote](Guide.md "Optional title")',
  "[SQuote](Spec.md 'Single title')",
  "[ParenTitle](Notes.md (Paren title))",
  '[WrappedTitle](Wrap.md\n"Title on next line")',
  "[WrappedDest](\nNextLine.md\n)",
  "[Parens](Notes(1).md)",
  "[Escaped](Notes\\(1\\).md)",
  "[EscapedHash](C\\#.md)",
  "[EscapedHashFrag](C\\#2.md#sec)",
  "[PctBackslash](a%5C_b.md)",
  "[BadPctKeep](My%20bad%ZZ.md)",
  "[BadUtf8](dir/a%FFb.md)",
  "[Entity](R&amp;D.md)",
  "[SlashInSeg](dir/a%2Fb.md)",
  "[EmptyDouble](a//b.md)",
  "[EmptyTrail](plans/)",
  "[Rooted](/notes/Plan.md)",
  "[Here](.)",
  "[Up](..)",
  "[Ref][r]\n\n[r]: Target.md",
  "[r]\n\n[r]: Short.md",
  "[X][R]\n\n[r]: Case.md",
  "![Alt [Inner](in.md)](pic.png)",
  "# Heading [[InHeading]]",
  "~~~\n[[InTilde]] [No](no.md)\n~~~",
  "Double ``[[InDouble]]`` and `[[InSingle]]`.",
  "[see [[Plan]] here](x.md)",
  "![Alt](diagram.png)",
  "| Col |\n| --- |\n| [[Plan\\|the plan]] |",
  "- ```\n  [a](A.md)\n  ```\n\nAfter [r](Real.md)",
  "> see [the long\n> label](A.md) here",
  "1. the ` key [a](A.md)\n2. the ` key [b](B.md)",
  "<!-- [[CommentWiki]] [C](comment.md) -->",
  "    [[IndentedWiki]] [I](indented.md)",
  '<a href="evil.md">fake</a> <x-wikilink data-target="Fake">Fake</x-wikilink>',
  "---\nqueries:\n  - \"[[InsideFm]]\"\n---\n\n[[Body]]",
  "---\n[[Unclosed]]",
  "[[ISTANBUL]] [[İstanbul]] [[istanbul]] [[ıstanbul]]",
  // One sample per guard: table overflow, long wiki name, escaped backticks, long ref def, footnote.
  `${"|a".repeat(128)}\n${"|:-:".repeat(128)}\n${"a\n".repeat(1_600)}[After](Table.md)`,
  `[[${"ğ".repeat(55)}|Long]]`,
  `${"\\``".repeat(1_050)} [[AfterBt]]`,
  `[big]: ${"a".repeat(4_200)}\n[r]: Kept.md\n[x][r]`,
  "[^1]: [[Plan]]",
];

/** GR3: behavioral parser fingerprint for the sweep to store (`store['link_parser']`). */
export const LINK_PARSER_FINGERPRINT: string = (() => {
  const results = LINK_FINGERPRINT_SAMPLES.map(s => extractLinks(s));
  return new Bun.CryptoHasher("sha256")
    .update(`links-v1\0${FOLDING}\0${JSON.stringify(results)}`)
    .digest("hex")
    .slice(0, 16);
})();

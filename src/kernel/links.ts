// GR1, GR2, GR3: Markdown wiki-link and path-link extractor built on `Bun.markdown.html`
// (`wikiLinks`, `noHtmlBlocks`, `noHtmlSpans`) with small pre-parse guards for Bun's known
// slow shapes (`\` before backticks and overlong reference definitions). Zero store or I/O deps.

import { FOLDING, fold } from "./fold";

/** GR1: maximum unique link anchors kept per note; link 501 and beyond stay plain text. */
export const LINK_MAX_PER_NOTE = 500;

/** GR1: maximum UTF-8 byte length of a folded `anchor_key`. */
export const LINK_KEY_MAX_BYTES = 255;

/** Upper bound on raw destination UTF-16 code units before rejecting a target. */
const DEST_RAW_MAX = 4096;

/** Pre-`fold` UTF-16 length guard so quadratic Unicode NFC cannot run on huge combining-mark runs. */
const TARGET_PREFOLD_MAX = 512;

/** Pre-parse guard: above this count of `` \` `` pairs, replace each pair so Bun stays linear. */
const ESCAPED_BACKTICK_GUARD_MAX = 100;

/** Pre-parse guard: reference-definition lines exceeding this length are neutralized before parsing. */
const REF_DEF_MAX_LEN = 4096;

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

const MD_OPTIONS = { wikiLinks: true, noHtmlBlocks: true, noHtmlSpans: true } as const;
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
 * GR1, GR2: decodes a Markdown destination (after Bun has already undone backslash escapes and
 * HTML character references): cut at first `#`/`?` (by caller), split on `/`, reject empty path
 * steps, then percent-decode valid hex runs per segment (`%ZZ` stays literal; invalid UTF-8,
 * decoded `/`, or control chars reject the whole link).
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
 * GR1, GR2: normalizes a raw written link target into `{ key, target, isPath }`, or returns `null`
 * for empty, external, fragment-only, empty-step, lone-surrogate, control-containing, or overlong targets.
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
function stripFrontmatter(text: string, truncated: boolean): string {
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

/** If `line` holds only spaces, tabs, and `>`, returns the count of `>`; otherwise `-1`. */
function blankQuoteCount(line: string): number {
  let quotes = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 62) quotes++;
    else if (c !== 32 && c !== 9) return -1;
  }
  return quotes;
}

/** Skips leading spaces/tabs and any mix of blockquote (`>`) and list (`-`, `+`, `*`, `1.`, `1)`) markers. */
function skipContainerMarkers(line: string): number {
  let p = 0;
  const len = line.length;
  while (p < len) {
    while (p < len && (line.charCodeAt(p) === 32 || line.charCodeAt(p) === 9)) p++;
    if (p >= len) break;
    const c = line.charCodeAt(p);
    if (c === 62) {
      p++;
      if (p < len && (line.charCodeAt(p) === 32 || line.charCodeAt(p) === 9)) p++;
      continue;
    }
    if ((c === 45 || c === 43 || c === 42) && p + 1 < len && (line.charCodeAt(p + 1) === 32 || line.charCodeAt(p + 1) === 9)) {
      p += 2;
      continue;
    }
    if (c >= 48 && c <= 57) {
      let d = p;
      while (d < len && d - p < 9 && line.charCodeAt(d) >= 48 && line.charCodeAt(d) <= 57) d++;
      if (d > p && d + 1 < len && (line.charCodeAt(d) === 46 || line.charCodeAt(d) === 41) && (line.charCodeAt(d + 1) === 32 || line.charCodeAt(d + 1) === 9)) {
        p = d + 2;
        continue;
      }
    }
    break;
  }
  return p;
}

/** Finds an unescaped `]:` at or after `from` inside `line`, or `-1`. */
function findDefColon(line: string, from: number): number {
  let p = from;
  while (p < line.length) {
    const idx = line.indexOf("]:", p);
    if (idx < 0) return -1;
    let bs = 0;
    for (let k = idx - 1; k >= 0 && line.charCodeAt(k) === 92; k--) bs++;
    if ((bs & 1) === 0) return idx;
    p = idx + 1;
  }
  return -1;
}

/** Finds the first unescaped occurrence of `ch` at or after `from` in `line`, or `-1`. */
function findUnescapedChar(line: string, ch: number, from: number): number {
  for (let p = from; p < line.length; p++) {
    const c = line.charCodeAt(p);
    if (c === 92 && p + 1 < line.length) {
      p++;
      continue;
    }
    if (c === ch) return p;
  }
  return -1;
}

/**
 * Normalizes line endings, collapses consecutive blank / quote-blank lines, and applies
 * pre-parse guards keeping `Bun.markdown.html` linear and bounded:
 *   (a) Convert `\r\n` and lone `\r` to `\n`.
 *   (b) Drop a line holding only spaces, tabs, and `>` when the line before it is one too
 *       with the same number of `>` (preserves every link).
 *   1. If more than `100` occurrences of `` \` `` appear, replace every `` \` `` with `"xx"`.
 *   2. Any reference link definition (`[label]: ...`, including inside quotes/lists, wrapped
 *      labels, and multi-line destinations/titles) longer than `4 KiB` has `]:` replaced with
 *      `] ` so Bun treats it as ordinary text.
 */
function guardMarkdownInput(text: string): string {
  // (a) Normalize line endings before line-splitting and Bun parsing.
  let out = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;

  const lines = out.split("\n");
  // (b) Drop consecutive blank / quote-blank lines with identical `>` count.
  const kept: string[] = [];
  let prevBlankQuotes = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const q = blankQuoteCount(line);
    if (q >= 0 && q === prevBlankQuotes) continue;
    prevBlankQuotes = q;
    kept.push(line);
  }
  out = kept.length === lines.length ? out : kept.join("\n");

  // Guard 1: escaped backticks (Bun's only quadratic repeated-unit shape).
  if (out.includes("\\`")) {
    let count = 0;
    let idx = out.indexOf("\\`");
    while (idx >= 0) {
      count++;
      if (count > ESCAPED_BACKTICK_GUARD_MAX) {
        out = out.replaceAll("\\`", "xx");
        break;
      }
      idx = out.indexOf("\\`", idx + 2);
    }
  }

  // Guard 2: overlong reference link definitions (after quote/list markers, wrapped label, multi-line title).
  if (out.includes("]:")) {
    const defLines = out.split("\n");
    let changed = false;
    for (let i = 0; i < defLines.length; i++) {
      const startLine = defLines[i]!;
      const startCol = skipContainerMarkers(startLine);
      if (startCol >= startLine.length || startLine.charCodeAt(startCol) !== 91) continue;

      // Scan label up to unescaped `]:` (allowing wrapped label across lines until a blank line).
      // CommonMark forbids unescaped `[` inside a link label; stopping and advancing `i` keeps this O(N).
      let closeLineIdx = -1;
      let closeCol = -1;
      let totalLen = 0;
      let failedAt = i;
      for (let j = i; j < defLines.length; j++) {
        const l = defLines[j]!;
        if (j > i && blankQuoteCount(l) >= 0) {
          failedAt = j;
          break;
        }
        const from = j === i ? startCol + 1 : skipContainerMarkers(l);
        const found = findDefColon(l, from);
        if (found >= 0) {
          // Ensure no unescaped `[` or `]` sits before `found`.
          const badOpen = findUnescapedChar(l, 91, from);
          const badClose = findUnescapedChar(l, 93, from);
          if ((badOpen >= 0 && badOpen < found) || (badClose >= 0 && badClose < found)) {
            failedAt = j > i ? j - 1 : j;
            break;
          }
          closeLineIdx = j;
          closeCol = found;
          totalLen += l.length;
          break;
        }
        if (findUnescapedChar(l, 93, from) >= 0 || findUnescapedChar(l, 91, from) >= 0) {
          failedAt = j > i ? j - 1 : j;
          break;
        }
        totalLen += l.length + 1;
        failedAt = j;
        if (totalLen > REF_DEF_MAX_LEN) break;
      }
      if (closeLineIdx < 0) {
        i = failedAt;
        continue;
      }

      // Measure destination and any opened multi-line title up to its closing delimiter or a blank line.
      let after = defLines[closeLineIdx]!.slice(closeCol + 2).trimStart();
      let needDest = after.length === 0;
      let checkDestNow = !needDest;
      let openTitleClose = 0;
      let scanIdx = closeLineIdx;
      const inspectRest = (s: string, parseDest: boolean): void => {
        if (parseDest) {
          const ts = s.trimStart();
          if (ts.length === 0) return;
          needDest = false;
          // Skip destination token (angle or bare) to check if a title opens on the same line.
          let p = 0;
          if (ts.charCodeAt(0) === 60) {
            const gt = findUnescapedChar(ts, 62, 1);
            p = gt >= 0 ? gt + 1 : ts.length;
          } else {
            while (p < ts.length && ts.charCodeAt(p) > 32) p++;
          }
          s = ts.slice(p);
        }
        if (openTitleClose === 0) {
          const ts = s.trimStart();
          if (ts.length === 0) return;
          const tc = ts.charCodeAt(0);
          if (tc === 34) openTitleClose = 34;
          else if (tc === 39) openTitleClose = 39;
          else if (tc === 40) openTitleClose = 41;
          else return;
          const end = findUnescapedChar(ts, openTitleClose, 1);
          if (end >= 0) openTitleClose = 0;
        } else {
          const end = findUnescapedChar(s, openTitleClose, 0);
          if (end >= 0) openTitleClose = 0;
        }
      };

      inspectRest(after, checkDestNow);
      let checkedNextForTitle = false;
      while (scanIdx + 1 < defLines.length) {
        const nextLine = defLines[scanIdx + 1]!;
        if (blankQuoteCount(nextLine) >= 0) break;
        const inner = nextLine.slice(skipContainerMarkers(nextLine));
        if (needDest) {
          scanIdx++;
          totalLen += 1 + nextLine.length;
          inspectRest(inner, true);
          continue;
        }
        if (openTitleClose !== 0) {
          scanIdx++;
          totalLen += 1 + nextLine.length;
          inspectRest(inner, false);
          if (openTitleClose === 0) break;
          continue;
        }
        if (!checkedNextForTitle) {
          checkedNextForTitle = true;
          const ts = inner.trimStart();
          const tc = ts.length > 0 ? ts.charCodeAt(0) : 0;
          if (tc === 34 || tc === 39 || tc === 40) {
            scanIdx++;
            totalLen += 1 + nextLine.length;
            inspectRest(ts, false);
            if (openTitleClose === 0) break;
            continue;
          }
        }
        break;
      }

      if (totalLen > REF_DEF_MAX_LEN) {
        const targetLine = defLines[closeLineIdx]!;
        defLines[closeLineIdx] = `${targetLine.slice(0, closeCol)}] ${targetLine.slice(closeCol + 2)}`;
        changed = true;
      }
      i = scanIdx;
    }
    if (changed) out = defLines.join("\n");
  }

  return out;
}

const A_HREF_PREFIX = 'a href="';
const WIKI_PREFIX = 'x-wikilink data-target="';

/**
 * GR1, GR2: extracts up to `LINK_MAX_PER_NOTE` (`500`) unique links from Markdown text using
 * `Bun.markdown.html` (`wikiLinks`, `noHtmlBlocks`, `noHtmlSpans`) with pre-parse guards.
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

  const safe = guardMarkdownInput(body);
  const html = Bun.markdown.html(safe, MD_OPTIONS);

  const out: ParsedLink[] = [];
  const seen = new Set<string>();
  const add = (rawAttr: string, kind: ParsedLinkKind): void => {
    if (out.length >= limit) return;
    const unescaped = unescapeHtmlAttr(rawAttr);
    const norm = normalizeLinkTarget(unescaped, kind);
    if (norm === null || seen.has(norm.key)) return;
    seen.add(norm.key);
    out.push({ ...norm, kind });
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
  "[[Notes#Summary]]",
  "![[Diagram]]",
  "[[[Nested]]]",
  "[[Re: budget]]",
  "[[https://example.com]]",
  "[[mailto:hi@example.com]]",
  "[[  ]]",
  `[[a${"b".repeat(99)}]]`,
  `[[a${"b".repeat(100)}]]`,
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
];

/** GR3: behavioral parser fingerprint for the sweep to store (`store['link_parser']`). */
export const LINK_PARSER_FINGERPRINT: string = (() => {
  const results = LINK_FINGERPRINT_SAMPLES.map(s => extractLinks(s));
  return new Bun.CryptoHasher("sha256")
    .update(`links-v1\0${FOLDING}\0${JSON.stringify(results)}`)
    .digest("hex")
    .slice(0, 16);
})();

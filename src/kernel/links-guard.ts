// GR1, GR2, GR3: pre-parse normalization and safety guards run before `Bun.markdown.html`.
// Order: line endings -> blank/quote-blank collapsing -> long wiki-name swap -> escaped-backtick
// guard -> overlong reference-definition / footnote / `[`-destination split -> table cell count.

const utf8 = new TextEncoder();

/** Guard 1: above this count of `` \`(?=`) `` sequences, neutralize them so Bun stays linear. */
export const ESCAPED_BACKTICK_GUARD_MAX = 1000;

/** Guard 2: reference-definition length ceiling (UTF-16 units) before breaking `]:`. */
export const REF_DEF_MAX_LEN = 4096;

/** Guard 3: table cell count (`cols * rows`) ceiling before parsing with `tables: false`. */
export const TABLE_CELLS_MAX = 200_000;

/** Long wiki-name swap: only targets exceeding Bun's 100-byte limit and within this char cap. */
const WIKI_BUN_BYTE_LIMIT = 100;
const WIKI_SWAP_MAX_CHARS = 1024;

export interface GuardedMarkdown {
  readonly text: string;
  readonly tables: boolean;
  readonly wikiTokenPrefix: string | null;
  readonly wikiTargets: ReadonlyMap<string, string> | null;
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

/** Returns the leading blockquote prefix of `line` (spaces/tabs/`>` up to first content char). */
function quotePrefixOf(line: string): string {
  let end = 0;
  let lastGt = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 62) {
      lastGt = i;
      end = i + 1;
    } else if (c === 32 || c === 9) {
      end = i + 1;
    } else {
      break;
    }
  }
  return lastGt >= 0 ? line.slice(0, lastGt + 1) : "";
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

/** Returns true if `line` (after quote/list markers) starts a reference link definition `[label]:`. */
function startsWithRefDef(line: string): boolean {
  const col = skipContainerMarkers(line);
  if (col >= line.length || line.charCodeAt(col) !== 91) return false;
  const colon = findDefColon(line, col + 1);
  if (colon < 0) return false;
  const badOpen = findUnescapedChar(line, 91, col + 1);
  const badClose = findUnescapedChar(line, 93, col + 1);
  return (badOpen < 0 || badOpen >= colon) && (badClose < 0 || badClose >= colon);
}

/** Picks a short fixed-length private-use token prefix guaranteed absent from `text` in O(N). */
function unusedWikiPrefix(text: string): string {
  const used = new Set<string>();
  const re = /\uE000(\d+)W/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) used.add(m[1]!);
  for (let n = 0; ; n++) {
    const key = String(n);
    if (!used.has(key)) return `\uE000${key}W`;
  }
}

/**
 * Swaps wiki targets longer than Bun's 100-byte limit (up to `|`, `\|`, or `]]` when a `]]`
 * closes later on the same line; no line end, `[`, `]`, `` ` ``, or `\`; at most `1,024` chars)
 * for short private-use tokens mapped back when reading tags. Code spans and fences still hide them.
 */
function swapLongWikiTargets(text: string): { text: string; prefix: string | null; targets: Map<string, string> | null } {
  if (!text.includes("[[")) return { text, prefix: null, targets: null };
  let prefix: string | null = null;
  let targets: Map<string, string> | null = null;
  let out = "";
  let copied = 0;
  let p = 0;
  let lineEnd = -1;
  let nextClose = -1;
  const len = text.length;

  while (p < len) {
    const open = text.indexOf("[[", p);
    if (open < 0) break;
    if (open >= lineEnd) {
      const nl = text.indexOf("\n", open);
      lineEnd = nl < 0 ? len : nl;
    }
    const tStart = open + 2;
    let end = -1;
    let sawAliasPipe = false;
    let valid = true;
    const maxScan = Math.min(lineEnd, tStart + WIKI_SWAP_MAX_CHARS + 1);
    for (let i = tStart; i < maxScan; i++) {
      const c = text.charCodeAt(i);
      if (c === 91 || c === 96) {
        valid = false;
        break;
      }
      if (c === 124) {
        // Pipe alias separator (`|`).
        end = i;
        sawAliasPipe = true;
        break;
      }
      if (c === 92) {
        if (i + 1 < lineEnd && text.charCodeAt(i + 1) === 124) {
          end = i;
          sawAliasPipe = true;
          break;
        }
        valid = false;
        break;
      }
      if (c === 93) {
        if (i + 1 < lineEnd && text.charCodeAt(i + 1) === 93) {
          end = i;
          break;
        }
        valid = false;
        break;
      }
    }
    // For alias forms (`[[target|...]]`), swap only when `]]` actually follows on the same line.
    if (valid && sawAliasPipe) {
      if (nextClose !== -2 && nextClose < end + 1) {
        const found = text.indexOf("]]", end + 1);
        nextClose = found < 0 ? -2 : found;
      }
      if (nextClose < 0 || nextClose >= lineEnd) valid = false;
    }
    if (valid && end > tStart && end - tStart <= WIKI_SWAP_MAX_CHARS) {
      const target = text.slice(tStart, end);
      if (utf8.encode(target).byteLength > WIKI_BUN_BYTE_LIMIT) {
        if (prefix === null) {
          prefix = unusedWikiPrefix(text);
          targets = new Map();
        }
        const token = `${prefix}${targets!.size}`;
        targets!.set(token, target);
        out += text.slice(copied, tStart) + token;
        copied = end;
        p = end;
        continue;
      }
    }
    p = tStart;
  }

  if (targets === null) return { text, prefix: null, targets: null };
  out += text.slice(copied);
  return { text: out, prefix, targets };
}

/**
 * Counts GFM table cells (`cols * rows`) across the final text that Bun will parse.
 * If the sum exceeds `TABLE_CELLS_MAX` (`200,000`), returns `false` so Bun parses with `tables: false`.
 */
function allowTables(text: string): boolean {
  if (!text.includes("-")) return true;
  const lines = text.split("\n");
  let cells = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const start = skipContainerMarkers(line);
    if (start >= line.length) continue;
    let hasDash = false;
    let isDelim = true;
    let cols = 0;
    let inDash = false;
    for (let k = start; k < line.length; k++) {
      const c = line.charCodeAt(k);
      if (c === 45) {
        hasDash = true;
        if (!inDash) {
          cols++;
          inDash = true;
        }
      } else if (c === 124 || c === 58 || c === 32 || c === 9) {
        if (c === 124) inDash = false;
      } else {
        isDelim = false;
        break;
      }
    }
    if (!isDelim || !hasDash || cols === 0) continue;
    let rows = 0;
    let j = i + 1;
    while (j < lines.length && blankQuoteCount(lines[j]!) < 0) {
      rows++;
      j++;
    }
    cells += cols * rows;
    if (cells > TABLE_CELLS_MAX) return false;
  }
  return true;
}

/**
 * Applies all pre-parse guards in fixed order:
 *   1. Normalize `\r\n` and bare `\r` to `\n`.
 *   2. Collapse consecutive blank / quote-blank lines with identical `>` count.
 *   3. Swap wiki targets longer than 100 UTF-8 bytes for short private-use tokens.
 *   4. Guard 1: if more than `1,000` occurrences of `` \`(?=`) `` appear, replace with `\u0001\u0001`.
 *   5. Guard 2 & footnotes: break `]:` to `] ` and insert a blank line after when the definition
 *      exceeds `4 KiB`, the label starts with `^`, or the destination starts with `[`.
 *   6. Table guard: disable GFM tables if estimated cell count exceeds `200,000`.
 */
export function guardMarkdownInput(text: string): GuardedMarkdown {
  // 1. Line endings.
  let out = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;

  // 2. Collapse consecutive blank / quote-blank lines with identical `>` count.
  const lines = out.split("\n");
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

  // 3. Lift Bun's 100-byte wiki target cap via short private-use token swap.
  const swapped = swapLongWikiTargets(out);
  out = swapped.text;

  // 4. Guard 1: only `` \` `` directly followed by another backtick is slow in Bun.
  if (out.includes("\\``")) {
    let count = 0;
    let idx = out.indexOf("\\``");
    while (idx >= 0) {
      count++;
      if (count > ESCAPED_BACKTICK_GUARD_MAX) {
        out = out.replace(/\\`(?=`)/g, "\u0001\u0001");
        break;
      }
      idx = out.indexOf("\\``", idx + 2);
    }
  }

  // 5. Guard 2 & footnotes: break overlong (>4 KiB), `[^...]` footnote, or `[`-destination defs
  //    and insert a matching blank line after so following definitions stay valid.
  if (out.includes("]:")) {
    const defLines = out.split("\n");
    const rebuilt: string[] = [];
    let changed = false;
    for (let i = 0; i < defLines.length; i++) {
      const startLine = defLines[i]!;
      const startCol = skipContainerMarkers(startLine);
      if (startCol >= startLine.length || startLine.charCodeAt(startCol) !== 91) {
        rebuilt.push(startLine);
        continue;
      }

      // Scan label up to unescaped `]:` (allowing wrapped labels; advancing `i` keeps this O(N)).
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
        for (let k = i; k <= failedAt; k++) rebuilt.push(defLines[k]!);
        i = failedAt;
        continue;
      }

      const labelStartsWithCaret = startCol + 1 < startLine.length && startLine.charCodeAt(startCol + 1) === 94;
      const after = defLines[closeLineIdx]!.slice(closeCol + 2).trimStart();
      let destStartsWithBracket = after.startsWith("[");
      let needDest = after.length === 0;
      let checkDestNow = !needDest;
      let openTitleClose = 0;
      let scanIdx = closeLineIdx;
      const inspectRest = (s: string, parseDest: boolean): void => {
        if (parseDest) {
          const ts = s.trimStart();
          if (ts.length === 0) return;
          if (ts.startsWith("[")) destStartsWithBracket = true;
          needDest = false;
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

      const mustBreak = totalLen > REF_DEF_MAX_LEN || labelStartsWithCaret || destStartsWithBracket;
      for (let k = i; k <= scanIdx; k++) {
        if (mustBreak && k === closeLineIdx) {
          const targetLine = defLines[closeLineIdx]!;
          rebuilt.push(`${targetLine.slice(0, closeCol)}] ${targetLine.slice(closeCol + 2)}`);
        } else {
          rebuilt.push(defLines[k]!);
        }
      }
      if (mustBreak) {
        changed = true;
        // Insert a blank line (keeping quote markers) only when the next line starts another definition.
        const nextAfter = scanIdx + 1 < defLines.length ? defLines[scanIdx + 1]! : null;
        if (nextAfter !== null && startsWithRefDef(nextAfter)) {
          rebuilt.push(quotePrefixOf(defLines[closeLineIdx]!));
        }
      }
      i = scanIdx;
    }
    if (changed) out = rebuilt.join("\n");
  }

  // 6. Table guard runs last on the exact text Bun will parse.
  const tables = allowTables(out);
  return { text: out, tables, wikiTokenPrefix: swapped.prefix, wikiTargets: swapped.targets };
}

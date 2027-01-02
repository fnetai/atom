// Shared pure module for reading and formatting Markdown properties in `@avioos/editor`
// and the shell's Information panel (`src/shell/views/inspector.tsx`).
// Only imports pure `src/shared/supersedes.ts`: no DOMPurify, no Markdown parser, no YAML parser.

import { supersedesKeyOf, unwrapBareWikiValue } from "../../src/shared/supersedes";

export const PROPERTIES_WHOLE_MAX = 6;
export const PROPERTIES_PREVIEW_COUNT = 5;
export const PROPERTY_NAME_CHAR_CAP = 200;
export const PROPERTY_CHIP_CHAR_CAP = 200;
export const PROPERTY_VALUE_CHAR_CAP = 2000;
export const PROPERTY_LIST_CHIP_CAP = 20;
export const PROPERTY_LIST_CHIP_STEP = 200;
export const PROPERTY_FAULT_LINE_CAP = 6;

/** ISO 8601 calendar date (`YYYY-MM-DD`). */
export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** ISO 8601 date and time (`YYYY-MM-DDTHH:MM[:SS[.sss]][Z|+HH:MM]`). */
export const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PLAIN_NUMBER_RE = /^[+-]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const WHITESPACE_OR_CTRL_RE = /[\s\u0000-\u001f\u007f]/;

const EXT_PICTO_RE = /\p{Extended_Pictographic}/u;
const JOIN_SCRIPT_RE =
  /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\p{Script=Nko}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Tibetan}\p{Script=Thaana}]/u;
const MARK_RE = /\p{M}/u;
const DEFAULT_IGNORABLE_RE = /\p{Default_Ignorable_Code_Point}/u;
const KEYCAP_BASE_RE = /^[#*0-9]$/;
const PLAIN_INT_RE = /^[+-]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|\d+)$/;
const WHITESPACE_CHAR_RE = /\s/u;

export type PropertyScalarItem =
  | { kind: "none"; text: string }
  | { kind: "tick"; checked: boolean; text: string }
  | { kind: "number"; text: string }
  | { kind: "date"; text: string }
  | { kind: "time"; text: string }
  | { kind: "link"; href: string; text: string }
  | { kind: "text"; text: string };

export type PropertyValue =
  | PropertyScalarItem
  | { kind: "list"; items: PropertyScalarItem[] }
  | { kind: "nested"; text: string };

export interface PropertyEntry {
  key: string;
  label: string;
  labelQuiet?: boolean;
  rawTags?: string | readonly unknown[];
  rawSupersedes?: string | readonly unknown[];
  supersedesHead?: string;
  value: PropertyValue;
}

export interface PropertyFormatOptions {
  formatDate?: (iso: string) => string;
  formatDateTime?: (iso: string) => string;
  locale?: string;
  now?: Date;
}

interface RawScanResult {
  order: Array<{ rawKey: string; quoted: boolean }>;
  rawScalars: Map<string, string>;
  rawLists: Map<string, Array<string | undefined>>;
  duplicateKeys: Set<string>;
}

const controlPicture = (char: string): string =>
  String.fromCodePoint(char === "\u007f" ? 0x2421 : 0x2400 + char.codePointAt(0)!);

const visibleCodePoint = (cp: number): string =>
  `\u2039U+${cp.toString(16).toUpperCase().padStart(4, "0")}\u203a`;

function isAlwaysInvisible(ch: string, cp: number): boolean {
  return (
    DEFAULT_IGNORABLE_RE.test(ch) ||
    (cp >= 0x0080 && cp <= 0x009f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x2800 ||
    (cp >= 0xfff9 && cp <= 0xfffb)
  );
}

function isSkinToneModifier(cp: number): boolean {
  return cp >= 0x1f3fb && cp <= 0x1f3ff;
}

function shouldKeepEmojiVS16(chars: readonly string[], idx: number): boolean {
  if (idx === 0) return false;
  const prev = chars[idx - 1]!;
  if (EXT_PICTO_RE.test(prev)) return true;
  // Keycap emoji order: digit / '#' / '*' + U+FE0F + U+20E3 (and legacy digit + U+20E3 + U+FE0F).
  if (KEYCAP_BASE_RE.test(prev) && chars[idx + 1] === "\u20e3") return true;
  if (prev === "\u20e3" && idx >= 2 && KEYCAP_BASE_RE.test(chars[idx - 2]!)) return true;
  return false;
}

function isEmojiJoinSide(chars: readonly string[], idx: number): boolean {
  const ch = chars[idx]!;
  if (EXT_PICTO_RE.test(ch)) return true;
  const cp = ch.codePointAt(0)!;
  if (isSkinToneModifier(cp)) return true;
  if (ch === "\ufe0f" && shouldKeepEmojiVS16(chars, idx)) return true;
  return false;
}

function isJoinScriptSide(chars: readonly string[], idx: number, dir: -1 | 1): boolean {
  let i = idx;
  while (i >= 0 && i < chars.length) {
    const ch = chars[i]!;
    if (JOIN_SCRIPT_RE.test(ch)) return true;
    if (MARK_RE.test(ch)) {
      i += dir;
      continue;
    }
    return false;
  }
  return false;
}

function shouldKeepJoiner(chars: readonly string[], idx: number): boolean {
  if (idx === 0 || idx === chars.length - 1) return false;
  // Emoji ZWJ sequences (only U+200D between emoji/modifiers/emoji-VS16).
  if (chars[idx] === "\u200d" && isEmojiJoinSide(chars, idx - 1) && isEmojiJoinSide(chars, idx + 1)) return true;
  // Script-aware joiners (Arabic, Syriac, Mongolian, N'Ko, Indic); never beside Latin, Greek, Cyrillic, or Han.
  return isJoinScriptSide(chars, idx - 1, -1) && isJoinScriptSide(chars, idx + 1, 1);
}

function escapePropertyString(text: string, keepLf: boolean, keepTab: boolean): string {
  const chars = Array.from(text);
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0)!;
    if (cp === 0x0a && keepLf) {
      out += ch;
      continue;
    }
    if (cp === 0x09 && keepTab) {
      out += ch;
      continue;
    }
    if (cp <= 0x1f || cp === 0x7f) {
      out += controlPicture(ch);
      continue;
    }
    if (cp === 0xfe0f) {
      out += shouldKeepEmojiVS16(chars, i) ? ch : visibleCodePoint(cp);
      continue;
    }
    if (cp === 0x200c || cp === 0x200d) {
      out += shouldKeepJoiner(chars, i) ? ch : visibleCodePoint(cp);
      continue;
    }
    if (isAlwaysInvisible(ch, cp)) {
      out += visibleCodePoint(cp);
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Escapes C0/C1 controls, DEL, BiDi override/isolate marks, zero-width/filler characters,
 * BOM, stray variation selectors, and Unicode Tag characters as visible glyphs without outer
 * FSI/PDI (callers wrap in `<bdi dir="auto">`). Preserves legitimate U+200C/U+200D joiners
 * between letters/emoji and U+FE0F after emoji.
 */
export function plainPropertyText(text: string): string {
  return escapePropertyString(text, false, false);
}

/**
 * Same as `plainPropertyText`, preserving benign line breaks (`\n`) for multiline scalar
 * property values (`m: |`) so lines render as lines while every other control stays a mark.
 */
export function plainPropertyLines(text: string): string {
  return escapePropertyString(text, true, false);
}

/**
 * Same as `plainPropertyText`, preserving benign multiline whitespace (`\n` and `\t`)
 * for monospace nested values and faulty block lines.
 */
export function plainPropertyMultiline(text: string): string {
  return escapePropertyString(text, true, true);
}

/** True when a property key holds no visible non-whitespace, non-control, non-invisible character. */
function isBlankOrInvisibleName(key: string): boolean {
  const chars = Array.from(key);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0)!;
    if (WHITESPACE_CHAR_RE.test(ch) || cp <= 0x1f || cp === 0x7f) continue;
    if (isAlwaysInvisible(ch, cp) || cp === 0xfe0f || cp === 0x200c || cp === 0x200d) continue;
    return false;
  }
  return true;
}

/** Returns English locale for the browser's region, matching `src/shell/when.ts`. */
function defaultLocale(): string {
  try {
    const lang = typeof navigator !== "undefined" ? navigator.language : "en";
    const region = new Intl.Locale(lang).maximize().region;
    return region ? `en-${region}` : "en";
  } catch {
    return "en";
  }
}

interface LocaleFormatters {
  dateFmt: Intl.DateTimeFormat;
  timeFmt: Intl.DateTimeFormat;
  weekdayFmt: Intl.DateTimeFormat;
  relFmt: Intl.RelativeTimeFormat;
}

const FORMATTER_CACHE_MAX = 8;
const formatterCache = new Map<string, LocaleFormatters>();

function getFormatters(lang: string): LocaleFormatters {
  const cached = formatterCache.get(lang);
  if (cached !== undefined) return cached;
  const created: LocaleFormatters = {
    dateFmt: new Intl.DateTimeFormat(lang, { day: "numeric", month: "long", year: "numeric" }),
    timeFmt: new Intl.DateTimeFormat(lang, { timeStyle: "short" }),
    weekdayFmt: new Intl.DateTimeFormat(lang, { weekday: "long" }),
    relFmt: new Intl.RelativeTimeFormat(lang, { numeric: "auto" }),
  };
  if (formatterCache.size >= FORMATTER_CACHE_MAX) {
    const firstKey = formatterCache.keys().next().value;
    if (firstKey !== undefined) formatterCache.delete(firstKey);
  }
  formatterCache.set(lang, created);
  return created;
}

const capital = (text: string): string => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** True only when `YYYY-MM-DD` names a real calendar date (never rolling `2024-02-30` to `2024-03-01`). */
function isRealCalendarDate(isoDate: string): boolean {
  const y = Number(isoDate.slice(0, 4));
  const m = Number(isoDate.slice(5, 7));
  const d = Number(isoDate.slice(8, 10));
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

/** True only when `value` is a real ISO date (`YYYY-MM-DD`). */
function isValidIsoDate(value: string): boolean {
  return ISO_DATE_RE.test(value) && isRealCalendarDate(value);
}

/** True only when `value` is a real ISO date-time (calendar date exists and clock time is valid). */
function isValidIsoDateTime(value: string): boolean {
  if (!ISO_TIME_RE.test(value) || !isRealCalendarDate(value.slice(0, 10))) return false;
  return !Number.isNaN(Date.parse(value));
}

/** Formats an ISO 8601 date (`YYYY-MM-DD`) identically to `saidDate` in `src/shell/when-fully.ts`. */
export function formatPropertyDate(iso: string, lang = defaultLocale()): string {
  const parts = iso.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  return getFormatters(lang).dateFmt.format(new Date(y, m - 1, d));
}

/** Formats an ISO 8601 timestamp identically to `saidWhenFully` in `src/shell/when-fully.ts`. */
export function formatPropertyDateTime(iso: string, lang = defaultLocale(), now = new Date()): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const fmts = getFormatters(lang);
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  const time = fmts.timeFmt.format(then);
  if (then.getTime() > now.getTime()) {
    return `${fmts.dateFmt.format(then)} at ${time}`;
  }
  if (days === 0) return `${capital(fmts.relFmt.format(0, "day"))} at ${time}`;
  if (days === 1) return `${capital(fmts.relFmt.format(-1, "day"))} at ${time}`;
  if (days <= 6) return `${fmts.weekdayFmt.format(then)} at ${time}`;
  return `${fmts.dateFmt.format(then)} at ${time}`;
}

/**
 * Returns `raw` ONLY when the entire string is a valid `http:`, `https:`, or `mailto:` URL
 * with no whitespace or control characters. Fragments (`#section`), `javascript:`, `data:`,
 * and relative paths return `null`.
 */
export function parsePropertyLink(raw: string): string | null {
  if (raw === "" || raw.startsWith("#") || raw.startsWith("//") || WHITESPACE_OR_CTRL_RE.test(raw)) {
    return null;
  }
  const colon = raw.indexOf(":");
  if (colon <= 0) return null;
  const scheme = raw.slice(0, colon).toLowerCase();
  if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "mailto:") {
    return null;
  }
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname === "") {
    return null;
  }
  return raw;
}

/**
 * Extracts the raw YAML frontmatter block from Markdown file text, matching the server's
 * `parseMarkdownFrontmatter` boundary rules (optional leading UTF-8 BOM, opening `---` line,
 * first closing `---` or `...` line). Returns LF-normalized inner block lines or `null`.
 */
export function extractFrontmatterBlock(rawText: string): string | null {
  const src = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  let openLen = 0;
  if (src.startsWith("---\n")) openLen = 4;
  else if (src.startsWith("---\r\n")) openLen = 5;
  else return null;

  let pos = openLen;
  let closeStart = -1;
  while (pos <= src.length) {
    const nl = src.indexOf("\n", pos);
    const lineEnd = nl === -1 ? src.length : nl;
    const rawLine = lineEnd > pos && src[lineEnd - 1] === "\r" ? src.slice(pos, lineEnd - 1) : src.slice(pos, lineEnd);
    if (rawLine === "---" || rawLine === "...") {
      closeStart = pos;
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (closeStart === -1) return null;
  return src.slice(openLen, closeStart).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

/** Decodes a YAML double-quoted scalar token including `\xNN`, `\uNNNN`, and `\UNNNNNNNN` escapes. */
function decodeYamlDoubleQuoted(token: string): string | null {
  if (token.length < 2 || token[0] !== '"' || token[token.length - 1] !== '"') return null;
  const inner = token.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    if (i >= inner.length) return null;
    const esc = inner[i]!;
    switch (esc) {
      case "0": out += "\0"; break;
      case "a": out += "\x07"; break;
      case "b": out += "\b"; break;
      case "t":
      case "\t": out += "\t"; break;
      case "n": out += "\n"; break;
      case "v": out += "\v"; break;
      case "f": out += "\f"; break;
      case "r": out += "\r"; break;
      case "e": out += "\x1b"; break;
      case " ": out += " "; break;
      case '"': out += '"'; break;
      case "/": out += "/"; break;
      case "\\": out += "\\"; break;
      case "N": out += "\u0085"; break;
      case "_": out += "\u00a0"; break;
      case "L": out += "\u2028"; break;
      case "P": out += "\u2029"; break;
      case "x": {
        const hex = inner.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 2;
        break;
      }
      case "u": {
        const hex = inner.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      case "U": {
        const hex = inner.slice(i + 1, i + 9);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
        const cp = Number.parseInt(hex, 16);
        if (cp > 0x10ffff) return null;
        out += String.fromCodePoint(cp);
        i += 8;
        break;
      }
      default:
        return null;
    }
  }
  return out;
}

function parseTopLevelKey(line: string): { key: string; rest: string; quoted: boolean } | null {
  if (line === "" || line[0] === " " || line[0] === "\t" || line[0] === "#") return null;
  const first = line[0]!;
  if (first === '"') {
    let i = 1;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const afterQuote = i + 1;
        let colon = afterQuote;
        while (colon < line.length && (line[colon] === " " || line[colon] === "\t")) colon++;
        if (line[colon] !== ":") return null;
        const next = line[colon + 1];
        if (next !== undefined && next !== " " && next !== "\t") return null;
        const decoded = decodeYamlDoubleQuoted(line.slice(0, afterQuote));
        if (decoded === null) return null;
        return { key: decoded, rest: line.slice(colon + 1), quoted: true };
      }
      i++;
    }
    return null;
  }
  if (first === "'") {
    let i = 1;
    let decoded = "";
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "'") {
        if (line[i + 1] === "'") {
          decoded += "'";
          i += 2;
          continue;
        }
        let colon = i + 1;
        while (colon < line.length && (line[colon] === " " || line[colon] === "\t")) colon++;
        if (line[colon] !== ":") return null;
        const next = line[colon + 1];
        if (next !== undefined && next !== " " && next !== "\t") return null;
        return { key: decoded, rest: line.slice(colon + 1), quoted: true };
      }
      decoded += ch;
      i++;
    }
    return null;
  }
  if (first === "?" || first === "-" || first === "[" || first === "{" || first === "&" || first === "*" || first === "!") {
    return null;
  }
  // Find the first `:` followed by whitespace or end-of-line.
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ":") {
      const next = line[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const key = line.slice(0, i).trimEnd();
        if (key === "") return null;
        return { key, rest: line.slice(i + 1), quoted: false };
      }
    }
  }
  return null;
}

function canonicalNumericKey(rawKey: string, quoted: boolean): string | null {
  if (quoted || !PLAIN_NUMBER_RE.test(rawKey)) return null;
  const parsed = Number(rawKey);
  if (!Number.isFinite(parsed)) return null;
  return String(Object.is(parsed, -0) ? 0 : parsed);
}

function isPlainSingleLineScalar(valuePart: string): boolean {
  if (valuePart === "") return false;
  const first = valuePart[0]!;
  if (
    first === '"' ||
    first === "'" ||
    first === "|" ||
    first === ">" ||
    first === "[" ||
    first === "{" ||
    first === "&" ||
    first === "*" ||
    first === "!" ||
    first === "?"
  ) {
    return false;
  }
  return true;
}

/** Splits a single-line flow list (`[1.10, 007, "a, b"]`) into optional plain scalar tokens. */
function scanFlowListRaw(valuePart: string): Array<string | undefined> | null {
  if (valuePart.length < 2 || valuePart[0] !== "[" || valuePart[valuePart.length - 1] !== "]") return null;
  const inner = valuePart.slice(1, -1);
  if (inner.trim() === "") return [];
  const items: Array<string | undefined> = [];
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[" || ch === "{" || ch === "]" || ch === "}") return null;
    if (ch === ",") {
      const part = inner.slice(start, i).trim();
      items.push(isPlainSingleLineScalar(part) ? part : undefined);
      start = i + 1;
    }
  }
  if (quote !== null) return null;
  const tail = inner.slice(start).trim();
  if (tail !== "") items.push(isPlainSingleLineScalar(tail) ? tail : undefined);
  return items;
}

/** Scans a block sequence (`- 1.10` / `  - 007`) into optional plain scalar tokens. */
function scanBlockListRaw(blockLines: readonly string[]): Array<string | undefined> | null {
  const items: Array<string | undefined> = [];
  let listIndent = -1;
  for (const line of blockLines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    if (line[indent] === "\t") return null;
    const after = line.slice(indent);
    if (listIndent === -1) listIndent = indent;
    if (indent !== listIndent) return null;
    if (after === "-") {
      items.push(undefined);
      continue;
    }
    if (!after.startsWith("- ")) return null;
    const itemText = stripInlineComment(after.slice(2)).trim();
    items.push(isPlainSingleLineScalar(itemText) ? itemText : undefined);
  }
  return items.length > 0 ? items : null;
}

function scanFrontmatterRaw(block: string): RawScanResult {
  const lines = block === "" ? [] : block.split("\n");
  const order: Array<{ rawKey: string; quoted: boolean }> = [];
  const rawCounts = new Map<string, number>();
  const canonicalCounts = new Map<string, number>();
  const rawScalars = new Map<string, string>();
  const rawLists = new Map<string, Array<string | undefined>>();
  const duplicateKeys = new Set<string>();

  const markDuplicate = (rawKey: string, quoted: boolean) => {
    duplicateKeys.add(rawKey);
    rawScalars.delete(rawKey);
    rawLists.delete(rawKey);
    const canon = canonicalNumericKey(rawKey, quoted) ?? (PLAIN_NUMBER_RE.test(rawKey) ? String(Number(rawKey)) : null);
    if (canon !== null) {
      duplicateKeys.add(canon);
      rawScalars.delete(canon);
      rawLists.delete(canon);
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    // Handle explicit YAML keys (`? foo`) by marking any matching plain key duplicate so we never spoof.
    if (line.startsWith("? ")) {
      const explicitKey = stripInlineComment(line.slice(2)).trim();
      if (explicitKey !== "") {
        rawCounts.set(explicitKey, (rawCounts.get(explicitKey) ?? 0) + 2);
        const canon = canonicalNumericKey(explicitKey, false);
        if (canon !== null) canonicalCounts.set(canon, (canonicalCounts.get(canon) ?? 0) + 2);
        markDuplicate(explicitKey, false);
      }
      i++;
      continue;
    }

    const parsed = parseTopLevelKey(line);
    if (parsed === null) {
      i++;
      continue;
    }
    const { key, rest, quoted } = parsed;
    const valuePart = stripInlineComment(rest).trim();
    const blockLines: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const nextLine = lines[j]!;
      const isCol0List = valuePart === "" && (nextLine === "-" || nextLine.startsWith("- "));
      if (nextLine === "" || nextLine.trim() === "" || nextLine[0] === " " || nextLine[0] === "\t" || nextLine[0] === "#" || isCol0List) {
        blockLines.push(nextLine);
        j++;
        continue;
      }
      break;
    }
    i = j;

    if (DANGEROUS_KEYS.has(key)) continue;

    const rawCount = (rawCounts.get(key) ?? 0) + 1;
    rawCounts.set(key, rawCount);
    const canon = canonicalNumericKey(key, quoted) ?? (PLAIN_NUMBER_RE.test(key) ? String(Number(key)) : null);
    let canonCount = 1;
    if (canon !== null) {
      canonCount = (canonicalCounts.get(canon) ?? 0) + 1;
      canonicalCounts.set(canon, canonCount);
    }

    if (rawCount === 1) {
      order.push({ rawKey: key, quoted });
    }
    if (rawCount > 1 || canonCount > 1) {
      markDuplicate(key, quoted);
      continue;
    }

    const hasBlockContent = blockLines.some(l => {
      const trimmed = l.trim();
      return trimmed !== "" && !trimmed.startsWith("#");
    });

    if (hasBlockContent) {
      if (valuePart === "") {
        const listRaw = scanBlockListRaw(blockLines);
        if (listRaw !== null) rawLists.set(key, listRaw);
      }
      // Nested mappings and multi-line scalars fall back to server-parsed values (`safeJson` / `plainPropertyLines`).
      continue;
    }

    if (isPlainSingleLineScalar(valuePart)) {
      rawScalars.set(key, valuePart);
    } else if (valuePart.startsWith("[")) {
      const flowRaw = scanFlowListRaw(valuePart);
      if (flowRaw !== null) rawLists.set(key, flowRaw);
    }
  }

  return { order, rawScalars, rawLists, duplicateKeys };
}

function isSameNumericSpelling(rawScalar: string | undefined, value: number): boolean {
  if (rawScalar === undefined || !PLAIN_NUMBER_RE.test(rawScalar)) return false;
  const parsed = Number(rawScalar);
  if (!Number.isFinite(parsed)) return false;
  const normalizedParsed = Object.is(parsed, -0) ? 0 : parsed;
  const normalizedVal = Object.is(value, -0) ? 0 : value;
  if (normalizedParsed !== normalizedVal) return false;
  if (PLAIN_INT_RE.test(rawScalar)) {
    if (!Number.isSafeInteger(normalizedVal)) return false;
    try {
      const sign = rawScalar.startsWith("-") ? -1n : 1n;
      const abs = rawScalar.replace(/^[+-]/, "");
      return sign * BigInt(abs) === BigInt(normalizedVal);
    } catch {
      return false;
    }
  }
  // Float or scientific notation: keep written spelling only when mantissa has <= 15 significant digits.
  const mantissa = rawScalar.replace(/^[+-]/, "").replace(/[eE][+-]?\d+$/, "").replace(".", "").replace(/^0+/, "");
  return mantissa.length <= 15;
}

/**
 * Returns canonical `new URL(raw).href` strictly for standalone `http://` or `https://` URLs
 * with no whitespace/control chars, no backslash, no username or password, and hostname <= 60 chars
 * (so a host whose real end is cut off is never a link).
 * Returns `null` for relative/scheme-less forms (`https:/api/v1/me`, `https:api/v1/me`),
 * credentialed or backslash-spoofed URLs, `mailto:`, `javascript:`, and fragments.
 */
export function webPropertyHref(raw: string): string | null {
  if (!/^https?:\/\//i.test(raw) || raw.includes("\\") || WHITESPACE_OR_CTRL_RE.test(raw)) {
    return null;
  }
  const rest = raw.slice(raw.indexOf("://") + 3);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority === "" || authority.includes("@")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname === "" ||
    parsed.hostname.length > 60 ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }
  return parsed.href;
}

/**
 * Returns `fallbackText` when the written host matches `canonicalHref`'s hostname (case aside);
 * otherwise returns `canonicalHref` so homographs or look-alike hosts never hide the real destination.
 */
export function webPropertyDisplayText(raw: string, canonicalHref: string, fallbackText: string): string {
  const rest = raw.slice(raw.indexOf("://") + 3);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  let writtenHost = authority;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    writtenHost = close === -1 ? authority : authority.slice(0, close + 1);
  } else {
    const colon = authority.indexOf(":");
    writtenHost = colon === -1 ? authority : authority.slice(0, colon);
  }
  const parsed = new URL(canonicalHref);
  return writtenHost.toLowerCase() === parsed.hostname.toLowerCase() ? fallbackText : canonicalHref;
}

const YAML_BOOL_OR_NULL_RE = /^(?:true|false|yes|no|on|off|y|n|null|~)$/i;
const YAML_NUMBER_RE = /^[-+]?(?:0x[0-9a-f_]+|0o[0-7_]+|0b[01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][-+]?\d+)?|\.inf|\.nan)$/i;
const YAML_INDICATOR_START_RE = /^[-?:,\[\]{}#&*!|>'"%@`]/;
const YAML_CTRL_OR_BREAK_RE = /[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/;

function needsYamlQuote(str: string, isKey: boolean): boolean {
  if (str === "" || str !== str.trim()) return true;
  if (YAML_CTRL_OR_BREAK_RE.test(str)) return true;
  if (YAML_BOOL_OR_NULL_RE.test(str) || YAML_NUMBER_RE.test(str)) return true;
  if (YAML_INDICATOR_START_RE.test(str)) return true;
  if (isKey && (str.includes(":") || /[\[\]{},]/.test(str))) return true;
  if (str.includes(": ") || str.endsWith(":")) return true;
  if (str.includes(" #") || str.includes("\t#")) return true;
  return false;
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(Object.is(value, -0) ? 0 : value);
  const str = String(value);
  return needsYamlQuote(str, false) ? JSON.stringify(str) : str;
}

function formatYamlKey(key: string): string {
  return needsYamlQuote(key, true) ? JSON.stringify(key) : key;
}

function formatYamlLines(value: unknown, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return ["[]"];
    const lines: string[] = [];
    for (const item of value) {
      if (Array.isArray(item)) {
        if (item.length === 0) {
          lines.push(`${pad}- []`);
        } else {
          const sub = formatYamlLines(item, indent + 2);
          lines.push(`${pad}- ${sub[0]!.slice(indent + 2)}`);
          for (let i = 1; i < sub.length; i++) lines.push(sub[i]!);
        }
      } else if (item !== null && typeof item === "object") {
        const keys = Object.keys(item).filter(k => !DANGEROUS_KEYS.has(k));
        if (keys.length === 0) {
          lines.push(`${pad}- {}`);
        } else {
          const sub = formatYamlLines(item, indent + 2);
          lines.push(`${pad}- ${sub[0]!.slice(indent + 2)}`);
          for (let i = 1; i < sub.length; i++) lines.push(sub[i]!);
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).filter(k => !DANGEROUS_KEYS.has(k));
    if (keys.length === 0) return ["{}"];
    const lines: string[] = [];
    for (const key of keys) {
      const k = formatYamlKey(key);
      const v = rec[key];
      if (Array.isArray(v)) {
        if (v.length === 0) {
          lines.push(`${pad}${k}: []`);
        } else {
          lines.push(`${pad}${k}:`);
          for (const sub of formatYamlLines(v, indent + 2)) lines.push(sub);
        }
      } else if (v !== null && typeof v === "object") {
        const childKeys = Object.keys(v as Record<string, unknown>).filter(ck => !DANGEROUS_KEYS.has(ck));
        if (childKeys.length === 0) {
          lines.push(`${pad}${k}: {}`);
        } else {
          lines.push(`${pad}${k}:`);
          for (const sub of formatYamlLines(v, indent + 2)) lines.push(sub);
        }
      } else {
        lines.push(`${pad}${k}: ${formatYamlScalar(v)}`);
      }
    }
    return lines;
  }
  return [`${pad}${formatYamlScalar(value)}`];
}

/** Formats a server-parsed nested object or array as readable 2-space indented lines (never raw text). */
export function formatParsedNested(value: unknown): string {
  return formatYamlLines(value, 0).join("\n");
}

/** True when `value` is an array containing only scalar values (`null`, string, number, boolean). */
export function plainList(value: unknown): value is (string | number | boolean | null)[] {
  return Array.isArray(value) && value.every(each => each === null || typeof each !== "object");
}

function classifyScalarItem(
  value: string | number | boolean | null | undefined,
  rawScalar: string | undefined,
  opts?: PropertyFormatOptions,
): PropertyScalarItem {
  if (value === null || value === undefined || value === "") {
    return { kind: "none", text: "—" };
  }
  if (typeof value === "boolean") {
    return { kind: "tick", checked: value, text: value ? "Yes" : "No" };
  }
  if (typeof value === "number") {
    const normalized = Object.is(value, -0) ? 0 : value;
    const text = isSameNumericSpelling(rawScalar, normalized) ? rawScalar! : String(normalized);
    return { kind: "number", text: plainPropertyText(text) };
  }
  const str = String(value);
  if (isValidIsoDate(str)) {
    const fmt = opts?.formatDate ?? ((iso: string) => formatPropertyDate(iso, opts?.locale));
    return { kind: "date", text: fmt(str) };
  }
  if (isValidIsoDateTime(str)) {
    const fmt = opts?.formatDateTime ?? ((iso: string) => formatPropertyDateTime(iso, opts?.locale, opts?.now));
    return { kind: "time", text: fmt(str) };
  }
  const link = parsePropertyLink(str);
  if (link !== null) {
    return { kind: "link", href: link, text: plainPropertyText(link) };
  }
  return { kind: "text", text: plainPropertyLines(str) };
}

/** Classifies a single parsed property value with optional raw scalar/list spelling. */
export function classifyPropertyValue(
  value: unknown,
  raw?: { scalar?: string; list?: readonly (string | undefined)[] },
  opts?: PropertyFormatOptions,
): PropertyValue {
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: "none", text: "—" };
    if (plainList(value)) {
      const rawList = raw?.list !== undefined && raw.list.length === value.length ? raw.list : undefined;
      return { kind: "list", items: value.map((item, idx) => classifyScalarItem(item, rawList?.[idx], opts)) };
    }
    // Nested arrays are always rendered from the server-parsed value (never raw frontmatter text).
    return { kind: "nested", text: plainPropertyMultiline(formatParsedNested(value)) };
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).filter(k => !DANGEROUS_KEYS.has(k));
    if (keys.length === 0) return { kind: "none", text: "—" };
    // Nested mappings are always rendered from the server-parsed value (never raw frontmatter text).
    return { kind: "nested", text: plainPropertyMultiline(formatParsedNested(value)) };
  }
  return classifyScalarItem(value as string | number | boolean | null | undefined, raw?.scalar, opts);
}

/** True when a property entry is a non-empty `queries` list rendered as a single collapsed line. */
export function isQueriesListEntry(entry: PropertyEntry): entry is PropertyEntry & { value: { kind: "list"; items: PropertyScalarItem[] } } {
  return entry.key === "queries" && entry.value.kind === "list" && entry.value.items.length > 0;
}

/**
 * Combines the server's parsed `doc.fields` with a pure line-order & unambiguous scalar/list
 * numeric-spelling scan of `doc.text`'s raw frontmatter block. Nested values always render from
 * the server-parsed value so displayed content can never diverge from stored data.
 */
export function extractProperties(
  rawText: string | null | undefined,
  fields: Record<string, unknown> | null | undefined,
  opts?: PropertyFormatOptions,
): PropertyEntry[] {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    return [];
  }
  const block = typeof rawText === "string" ? extractFrontmatterBlock(rawText) : null;
  const scanned =
    block !== null
      ? scanFrontmatterRaw(block)
      : {
          order: [],
          rawScalars: new Map<string, string>(),
          rawLists: new Map<string, Array<string | undefined>>(),
          duplicateKeys: new Set<string>(),
        };

  const out: PropertyEntry[] = [];
  const emitted = new Set<string>();
  const pushEntry = (fieldKey: string, rawKey: string, labelSource: string) => {
    if (DANGEROUS_KEYS.has(fieldKey) || emitted.has(fieldKey)) return;
    emitted.add(fieldKey);
    const quiet = isBlankOrInvisibleName(labelSource);
    const rawTags =
      fieldKey === "tags" && (typeof fields[fieldKey] === "string" || Array.isArray(fields[fieldKey]))
        ? (fields[fieldKey] as string | readonly unknown[])
        : undefined;
    const rawSupersedes =
      fieldKey === "supersedes" && (typeof fields[fieldKey] === "string" || Array.isArray(fields[fieldKey]))
        ? (fields[fieldKey] as string | readonly unknown[])
        : undefined;
    const supersedesHead = fieldKey === "supersedes" && block !== null ? block : undefined;
    out.push({
      key: fieldKey,
      label: quiet ? "(no name)" : plainPropertyText(labelSource),
      ...(quiet ? { labelQuiet: true } : {}),
      ...(rawTags !== undefined ? { rawTags } : {}),
      ...(rawSupersedes !== undefined ? { rawSupersedes } : {}),
      ...(supersedesHead !== undefined ? { supersedesHead } : {}),
      value: classifyPropertyValue(
        fields[fieldKey],
        {
          scalar: scanned.rawScalars.get(rawKey),
          list: scanned.rawLists.get(rawKey),
        },
        opts,
      ),
    });
  };

  for (const { rawKey, quoted } of scanned.order) {
    if (Object.prototype.hasOwnProperty.call(fields, rawKey)) {
      pushEntry(rawKey, rawKey, rawKey);
      continue;
    }
    const canon = canonicalNumericKey(rawKey, quoted);
    if (canon !== null && Object.prototype.hasOwnProperty.call(fields, canon)) {
      // Only use raw numeric key label when canonical numeric spelling matches stored key.
      const keepLabel =
        scanned.duplicateKeys.has(rawKey) || scanned.duplicateKeys.has(canon) || !isSameNumericSpelling(rawKey, Number(canon))
          ? canon
          : rawKey;
      pushEntry(canon, rawKey, keepLabel);
    }
  }
  for (const key of Object.keys(fields)) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      pushEntry(key, key, key);
    }
  }
  const queriesIdx = out.findIndex(entry => entry.key === "queries");
  if (queriesIdx >= 0 && queriesIdx < out.length - 1) {
    const [queriesEntry] = out.splice(queriesIdx, 1);
    out.push(queriesEntry!);
  }
  return out;
}

/** One plain value as a person reads it (for non-Markdown `Content` rows in Info). */
export function plainValue(value: string | number | boolean | null, opts?: PropertyFormatOptions): string {
  if (value === null) return "—";
  if (value === true) return "Yes";
  if (value === false) return "No";
  if (typeof value === "string" && isValidIsoDate(value)) {
    return (opts?.formatDate ?? ((iso: string) => formatPropertyDate(iso, opts?.locale)))(value);
  }
  if (typeof value === "string" && isValidIsoDateTime(value)) {
    return (opts?.formatDateTime ?? ((iso: string) => formatPropertyDateTime(iso, opts?.locale, opts?.now)))(value);
  }
  return plainPropertyText(String(value));
}

/** A field's value as a person reads it: a plain list joined, nested objects/arrays summarized by size. */
export function shownValue(value: unknown, opts?: PropertyFormatOptions): string {
  if (plainList(value)) return value.map(item => plainValue(item, opts)).join(", ");
  if (Array.isArray(value)) return value.length === 1 ? "1 item" : `${value.length} items`;
  if (value !== null && typeof value === "object") {
    const size = Object.keys(value).length;
    return size === 1 ? "1 field" : `${size} fields`;
  }
  return plainValue(value as string | number | boolean | null, opts);
}

const FORBIDDEN_TAG_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]|[\u{E0000}-\u{E007F}]/u;
const COMBINING_MARK_RE = /\p{M}/u;
const TAG_MAX_UTF8_BYTES = 64;
const TAG_MAX_CONSECUTIVE_MARKS = 30;
const TAG_MAX_TOTAL_MARKS = 64;
const TAGS_PER_NOTE_MAX = 32;

/** Pure UTF-8 byte count with zero imports (matches TextEncoder byte length for well-formed strings). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Validates and normalizes a tag chip value with the exact rules used by `src/kernel/tags.ts`.
 * Returns the display string, or `null` when invalid.
 */
export function tagChipValue(raw: string): string | null {
  if (!raw.isWellFormed() || FORBIDDEN_TAG_RE.test(raw)) return null;
  let cleaned = raw.trim();
  if (cleaned.startsWith("#")) cleaned = cleaned.slice(1).trim();
  if (cleaned === "") return null;
  const display = cleaned.normalize("NFC");
  if (display === "" || FORBIDDEN_TAG_RE.test(display)) return null;
  let runMarks = 0;
  let totalMarks = 0;
  for (const ch of display) {
    if (COMBINING_MARK_RE.test(ch)) {
      runMarks++;
      totalMarks++;
      if (runMarks > TAG_MAX_CONSECUTIVE_MARKS || totalMarks > TAG_MAX_TOTAL_MARKS) return null;
    } else {
      runMarks = 0;
    }
  }
  const len = utf8ByteLength(display);
  if (len < 1 || len > TAG_MAX_UTF8_BYTES) return null;
  return display;
}

/** True when a property entry is `tags`. */
export function isTagsPropertyEntry(entry: PropertyEntry): boolean {
  return entry.key === "tags";
}

export interface TagChipItem {
  text: string;
  tag: string | null;
  item?: PropertyScalarItem;
}

/**
 * Extracts chip entries for a `tags` property (list of scalars without comma-splitting, or single
 * comma-separated text string matching `src/kernel/tags.ts`). Returns `null` when not a `tags`
 * property or when no valid tag exists (falling back to normal rendering).
 */
export function extractTagChipItems(entry: PropertyEntry): TagChipItem[] | null {
  if (!isTagsPropertyEntry(entry)) return null;
  const val = entry.value;
  if (val.kind === "list") {
    if (val.items.length === 0) return null;
    const rawArr = Array.isArray(entry.rawTags) && entry.rawTags.length === val.items.length ? entry.rawTags : null;
    let validCount = 0;
    const out: TagChipItem[] = val.items.map((item, idx) => {
      if (item.kind !== "text") return { text: item.text, tag: null, item };
      const raw = rawArr !== null ? (typeof rawArr[idx] === "string" ? rawArr[idx] : null) : item.text;
      const tag = raw !== null && validCount < TAGS_PER_NOTE_MAX ? tagChipValue(raw) : null;
      if (tag !== null) {
        validCount++;
        return { text: tag, tag, item };
      }
      return { text: rawArr !== null ? item.text : plainPropertyText(item.text), tag: null, item };
    });
    return validCount > 0 ? out : null;
  }
  if (val.kind === "text") {
    const rawStr = typeof entry.rawTags === "string" ? entry.rawTags : val.text;
    const parts = rawStr.split(",");
    const out: TagChipItem[] = [];
    let validCount = 0;
    for (const part of parts) {
      if (part === "" || (/^\s*$/u.test(part) && !FORBIDDEN_TAG_RE.test(part))) continue;
      const tag = validCount < TAGS_PER_NOTE_MAX ? tagChipValue(part) : null;
      if (tag !== null) {
        validCount++;
        out.push({ text: tag, tag });
        continue;
      }
      const escaped = plainPropertyText(part.replace(/^[ \t]+|[ \t]+$/g, ""));
      if (escaped !== "") out.push({ text: escaped, tag: null });
    }
    return validCount > 0 ? out : null;
  }
  return null;
}

export interface SupersedesItem {
  text: string;
  raw: string | null;
  item?: PropertyScalarItem;
}

/**
 * Extracts `supersedes` property entries (single string, list of strings, or bare unquoted YAML
 * `[[...]]` nested arrays, never comma-split). Returns `null` when not a `supersedes` entry or
 * when no valid string or bare wiki-link value exists.
 */
export function extractSupersedesItems(entry: PropertyEntry, opts?: PropertyFormatOptions): SupersedesItem[] | null {
  if (entry.key !== "supersedes") return null;
  const val = entry.value;
  if (val.kind === "text") {
    const raw = (typeof entry.rawSupersedes === "string" ? entry.rawSupersedes : val.text).trim();
    return raw !== "" ? [{ text: val.text, raw }] : null;
  }
  if (val.kind === "list") {
    if (val.items.length === 0) return null;
    const rawArr = Array.isArray(entry.rawSupersedes) && entry.rawSupersedes.length === val.items.length ? entry.rawSupersedes : null;
    let hasAny = false;
    const out: SupersedesItem[] = val.items.map((item, idx) => {
      if (item.kind !== "text") return { text: item.text, raw: null, item };
      const rawCandidate = rawArr !== null ? (typeof rawArr[idx] === "string" ? rawArr[idx] : null) : item.text;
      const trimmed = rawCandidate !== null ? rawCandidate.trim() : "";
      if (trimmed !== "") {
        hasAny = true;
        return { text: item.text, raw: trimmed, item };
      }
      return { text: item.text, raw: null, item };
    });
    return hasAny ? out : null;
  }
  if (val.kind === "nested" && Array.isArray(entry.rawSupersedes)) {
    const bareWhole = unwrapBareWikiValue(entry.rawSupersedes, entry.supersedesHead);
    if (bareWhole !== null && supersedesKeyOf(bareWhole) !== null) {
      return [{ text: plainPropertyText(bareWhole), raw: bareWhole.trim() }];
    }
    let hasBareWiki = false;
    let hasAny = false;
    const out: SupersedesItem[] = [];
    for (const rawEl of entry.rawSupersedes) {
      if (typeof rawEl === "string") {
        const item = classifyScalarItem(rawEl, undefined, opts);
        if (item.kind === "text") {
          const trimmed = rawEl.trim();
          if (trimmed !== "") {
            hasAny = true;
            out.push({ text: item.text, raw: trimmed, item });
            continue;
          }
        }
        out.push({ text: item.text, raw: null, item });
        continue;
      }
      if (Array.isArray(rawEl)) {
        const bare = unwrapBareWikiValue(rawEl, entry.supersedesHead);
        if (bare !== null && supersedesKeyOf(bare) !== null) {
          hasBareWiki = true;
          hasAny = true;
          out.push({ text: plainPropertyText(bare), raw: bare.trim() });
          continue;
        }
        out.push({ text: plainPropertyMultiline(formatParsedNested(rawEl)), raw: null });
        continue;
      }
      if (rawEl !== null && typeof rawEl === "object") {
        out.push({ text: plainPropertyMultiline(formatParsedNested(rawEl)), raw: null });
        continue;
      }
      const item = classifyScalarItem(rawEl as number | boolean | null | undefined, undefined, opts);
      out.push({ text: item.text, raw: null, item });
    }
    return hasBareWiki && hasAny ? out : null;
  }
  return null;
}

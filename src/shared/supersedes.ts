// GR10: pure `supersedes:` target normalizer shared by kernel, server, shell, and apps/editor.
// Zero Bun/Node/DOM dependencies — imports only `fold` from `./fold`.
//
// Accepts plain note titles (e.g. `"First idea for heating"`), relative paths, and Obsidian-style
// wholly wrapped wiki targets — quoted or bare unquoted YAML `[[...]]` (parsed as `[["..."]]`) —
// such as `"[[First idea for heating]]"`, `"[[Target|Shown]]"`, `"[[Target\\|Shown]]"`, and
// `"[[Target#Section]]"`. Returns `{ key, target, isPath }` where `key = fold(target)` matches
// `atom_edge.anchor_key`, or `null` when empty or invalid.

import { fold } from "./fold";

/** GR10: maximum unique `supersedes` entries kept per note. */
export const SUPERSEDES_MAX_PER_ATOM = 32;

/** GR10: maximum raw array entries scanned from `doc.fields.supersedes` before stopping. */
export const SUPERSEDES_SCAN_MAX = 256;

/** GR10: maximum UTF-8 byte length of a folded `supersedes` `anchor_key` (matches `LINK_KEY_MAX_BYTES`). */
export const SUPERSEDES_KEY_MAX_BYTES = 255;

const DEST_RAW_MAX = 4096;
const TARGET_PREFOLD_MAX = 512;
const WIKI_SCHEME_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|mailto:)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const utf8 = new TextEncoder();

export interface ParsedSupersedesTarget {
  /** Folded target stored as `atom_edge.anchor_key` (`<= 255` UTF-8 bytes). */
  readonly key: string;
  /** Trimmed written target (outer `[[...]]`, `|alias`, and `#fragment` removed when wiki-wrapped). */
  readonly target: string;
  /** True when `target` contains `/`, or is `.` or `..` (resolved relative to the note's folder). */
  readonly isPath: boolean;
}

/** Splits a wholly wrapped wiki-link body on its first `|` separator (mirroring `apps/editor/wiki-links.ts`). */
function splitWikiAlias(raw: string): { targetPart: string; alias: string | null } {
  const pipe = raw.indexOf("|");
  if (pipe < 0) return { targetPart: raw, alias: null };
  const escaped = pipe > 0 && raw.charCodeAt(pipe - 1) === 92;
  return {
    targetPart: escaped ? raw.slice(0, pipe - 1) : raw.slice(0, pipe),
    alias: raw.slice(pipe + 1),
  };
}

/**
 * Unwraps a wholly wrapped `[[...]]` target using the wiki-link rule.
 * Returns `null` when the body is empty or starts with `#` or `//`.
 */
function unwrapWikiSupersedes(inner: string): { target: string; rawTargetPart: string; alias: string | null } | null {
  const { targetPart, alias } = splitWikiAlias(inner);
  let rawTargetPart = targetPart.trim();
  if (rawTargetPart.endsWith("\\")) rawTargetPart = rawTargetPart.slice(0, -1).trim();
  if (rawTargetPart.length === 0 || rawTargetPart.startsWith("#") || rawTargetPart.startsWith("//")) return null;
  const hash = rawTargetPart.indexOf("#");
  const target = hash >= 0 ? rawTargetPart.slice(0, hash).trim() : rawTargetPart;
  return { target, rawTargetPart, alias };
}

/** Rejects empty path steps (`a//b`, `plans/`, `/a/`, `/`). Leading `/a/b` is kept as `isPath: true` so GR2 leaves it unresolved. */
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
 * GR10: normalizes one raw `supersedes:` value into `{ key, target, isPath }`, or `null` when
 * empty, external, malformed, control-containing, empty-step, or over `255` UTF-8 bytes folded.
 * Shared verbatim by write-time edge resolution, Info, and the Markdown reader head.
 */
export function parseSupersedesTarget(raw: unknown): ParsedSupersedesTarget | null {
  if (typeof raw !== "string" || raw.length > DEST_RAW_MAX) return null;
  if (!raw.isWellFormed() || CONTROL_CHAR_RE.test(raw)) return null;
  let target = raw.trim();
  if (target.length === 0) return null;

  // Reject bare empty wiki wrapper `"[[]]"` and unwrap wholly wrapped `[[...]]` targets.
  if (target === "[[]]") return null;
  if (target.startsWith("[[") && target.endsWith("]]") && target.length > 4) {
    const inner = target.slice(2, -2);
    if (!inner.includes("[[") && !inner.includes("]]")) {
      const unwrapped = unwrapWikiSupersedes(inner);
      if (unwrapped === null) return null;
      target = unwrapped.target;
    }
  }

  if (target.length === 0 || target.length > TARGET_PREFOLD_MAX) return null;
  if (!target.isWellFormed() || CONTROL_CHAR_RE.test(target)) return null;
  if (WIKI_SCHEME_RE.test(target)) return null;
  if (target.includes("/") && hasEmptyPathStep(target)) return null;

  const isPath = target.includes("/") || target === "." || target === "..";
  const key = fold(target);
  if (key.length === 0 || utf8.encode(key).byteLength > SUPERSEDES_KEY_MAX_BYTES) return null;
  return { key, target, isPath };
}

/**
 * Display label for a resolved `supersedes:` head link.
 * For a wholly wrapped `[[...]]` value, matches inline wiki-link display text:
 * the trimmed alias when present and non-empty, otherwise the target as written
 * (with `#section` kept and trailing `\` removed). Unwrapped values stay as written.
 */
export function supersedesDisplayText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]") && trimmed.length > 4) {
    const inner = trimmed.slice(2, -2);
    if (!inner.includes("[[") && !inner.includes("]]")) {
      const unwrapped = unwrapWikiSupersedes(inner);
      if (unwrapped !== null) {
        const trimmedAlias = unwrapped.alias !== null ? unwrapped.alias.trim() : "";
        return trimmedAlias.length > 0 ? trimmedAlias : unwrapped.rawTargetPart;
      }
    }
  }
  return raw;
}

/**
 * GR10: returns the folded `anchor_key` for one raw `supersedes:` value, or `null` when invalid.
 * Matches `atom_edge.anchor_key` and `GET /api/v1/atoms/:id/links?kind=supersedes` `key`.
 */
export function supersedesKeyOf(raw: unknown): string | null {
  return parseSupersedesTarget(raw)?.key ?? null;
}

/**
 * Returns the text between the opening `---` line and the first closing `---` or `...` line
 * (matching `parseMarkdownFrontmatter` boundaries), or `null` when absent.
 */
function frontmatterHead(rawText: string | null | undefined): string | null {
  if (typeof rawText !== "string") return null;
  const src = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  let openLen = 0;
  if (src.startsWith("---\n")) openLen = 4;
  else if (src.startsWith("---\r\n")) openLen = 5;
  else return null;

  let pos = openLen;
  while (pos <= src.length) {
    const nl = src.indexOf("\n", pos);
    const lineEnd = nl === -1 ? src.length : nl;
    const rawLine = lineEnd > pos && src[lineEnd - 1] === "\r" ? src.slice(pos, lineEnd - 1) : src.slice(pos, lineEnd);
    if (rawLine === "---" || rawLine === "...") {
      return src.slice(openLen, pos);
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

/**
 * Converts one unquoted YAML `[[...]]` value (parsed by YAML as `[["..."]]` or `[[2026]]`) back
 * to its equivalent quoted `"[[...]]"` string, or returns a plain string unchanged.
 * Bare numbers count only when `Number.isSafeInteger(inner)` (excluding `-0`) and the note's
 * frontmatter `head` holds `[[${inner}]]` written the same way.
 */
export function unwrapBareWikiValue(value: unknown, head?: string | null): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length === 1 && Array.isArray(value[0]) && value[0].length === 1) {
    const inner = value[0][0];
    if (typeof inner === "string") return `[[${inner}]]`;
    if (
      typeof inner === "number" &&
      Number.isSafeInteger(inner) &&
      !Object.is(inner, -0) &&
      typeof head === "string" &&
      head.includes(`[[${inner}]]`)
    ) {
      return `[[${inner}]]`;
    }
  }
  return null;
}

/**
 * GR10: extracts bounded, deduplicated `supersedes:` targets from an atom's parsed `doc`.
 * Accepts a single string, a bare unquoted YAML `[[...]]` value (`[["..."]]`, or safe integer
 * `[[2026]]` when the frontmatter head holds the number written the same way), or an array of
 * those entries, capped at `32`.
 */
export function extractSupersedesTargets(doc: unknown): ParsedSupersedesTarget[] {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return [];
  const docRec = doc as Record<string, unknown>;
  const fields = docRec.fields;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields) || !Object.hasOwn(fields, "supersedes")) {
    return [];
  }
  const raw = (fields as Record<string, unknown>).supersedes;
  const head = frontmatterHead(typeof docRec.text === "string" ? docRec.text : null);
  const whole = unwrapBareWikiValue(raw, head);
  const items: unknown[] = whole !== null ? [whole] : Array.isArray(raw) ? raw : [];
  if (items.length === 0) return [];

  const out: ParsedSupersedesTarget[] = [];
  const seen = new Set<string>();
  const scanLimit = Math.min(items.length, SUPERSEDES_SCAN_MAX);
  for (let i = 0; i < scanLimit; i++) {
    if (out.length >= SUPERSEDES_MAX_PER_ATOM) break;
    const candidate = unwrapBareWikiValue(items[i], head);
    if (candidate === null) continue;
    const parsed = parseSupersedesTarget(candidate);
    if (parsed === null || seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    out.push(parsed);
  }
  return out;
}

/** Fast order-insensitive key equality so saves with unchanged `supersedes:` skip edge SQL. */
export function sameSupersedesTargets(
  a: readonly ParsedSupersedesTarget[],
  b: readonly ParsedSupersedesTarget[],
): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  const keys = new Set<string>();
  for (const item of a) keys.add(item.key);
  for (const item of b) {
    if (!keys.has(item.key)) return false;
  }
  return true;
}

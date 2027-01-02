// GR10: pure `supersedes:` target normalizer shared by kernel, server, shell, and apps/editor.
// Zero Bun/Node/DOM dependencies — imports only `fold` from `./fold`.
//
// Accepts plain note titles (e.g. `"First idea for heating"`), relative paths, and Obsidian-style
// wholly wrapped wiki targets (e.g. `"[[First idea for heating]]"`, `"[[Target|Shown]]"`,
// `"[[Target\\|Shown]]"`, `"[[Target#Section]]"`). Returns `{ key, target, isPath }` where
// `key = fold(target)` matches `atom_edge.anchor_key`, or `null` when empty or invalid.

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

/** Splits a wiki-link body on its first `|` separator (mirroring `src/kernel/links.ts`). */
function splitWikiAlias(raw: string): string {
  const pipe = raw.indexOf("|");
  if (pipe < 0) return raw;
  return pipe > 0 && raw.charCodeAt(pipe - 1) === 92 ? raw.slice(0, pipe - 1) : raw.slice(0, pipe);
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
      target = splitWikiAlias(inner).trim();
      if (target.endsWith("\\")) target = target.slice(0, -1).trim();
      if (target.length === 0 || target.startsWith("#") || target.startsWith("//")) return null;
      const hash = target.indexOf("#");
      if (hash >= 0) target = target.slice(0, hash).trim();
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
 * GR10: returns the folded `anchor_key` for one raw `supersedes:` value, or `null` when invalid.
 * Matches `atom_edge.anchor_key` and `GET /api/v1/atoms/:id/links?kind=supersedes` `key`.
 */
export function supersedesKeyOf(raw: unknown): string | null {
  return parseSupersedesTarget(raw)?.key ?? null;
}

/**
 * GR10: extracts bounded, deduplicated `supersedes:` targets from an atom's parsed `doc`.
 * Accepts either a single string or an array of strings (skipping non-strings), capped at `32`.
 */
export function extractSupersedesTargets(doc: unknown): ParsedSupersedesTarget[] {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return [];
  const fields = (doc as Record<string, unknown>).fields;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields) || !Object.hasOwn(fields, "supersedes")) {
    return [];
  }
  const raw = (fields as Record<string, unknown>).supersedes;
  const items: unknown[] = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  if (items.length === 0) return [];

  const out: ParsedSupersedesTarget[] = [];
  const seen = new Set<string>();
  const scanLimit = Math.min(items.length, SUPERSEDES_SCAN_MAX);
  for (let i = 0; i < scanLimit; i++) {
    if (out.length >= SUPERSEDES_MAX_PER_ATOM) break;
    const parsed = parseSupersedesTarget(items[i]);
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

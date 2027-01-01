// GR8 (Format 20): pure tag extraction, normalization, spelling selection, and markdown-subtype
// resolution shared by SQLite/PostgreSQL storage, backfills, write-time sync, and visible reads.

import type { Id } from "../../contract/model";
import { fold, limitCombiningMarks } from "./fold";
import { TYPE_CHAIN_MAX } from "./text";

/** GR8: maximum UTF-8 bytes allowed for `tag_key` and `display`. */
export const TAG_KEY_MAX_BYTES = 64;

/** GR8: maximum distinct tags stored per atom from frontmatter. */
export const TAGS_MAX_PER_ATOM = 32;

/** GR8: allowed values for `atom_tag.source`. */
export const TAG_SOURCES = ["frontmatter", "agent", "suggested"] as const;
export type TagSource = (typeof TAG_SOURCES)[number];

export interface ParsedTag {
  readonly tag_key: string;
  readonly display: string;
}

export interface AtomTagRow {
  readonly atom_id: Id;
  readonly tag_key: string;
  readonly display: string;
  readonly source: TagSource;
}

/** C0, DEL, C1, zero-width/word-joiner, line/paragraph separators, BiDi overrides/isolates/BOM, and Unicode Tag chars. */
const FORBIDDEN_TAG_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]|[\u{E0000}-\u{E007F}]/u;

const utf8Encoder = new TextEncoder();

function utf8Bytes(s: string): number {
  return utf8Encoder.encode(s).length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * GR8: normalizes a raw tag string into `{ tag_key, display }`, or `null` when empty or invalid.
 * - Drops a single leading `#` (e.g. `#focus` -> `focus`).
 * - Keeps `a/b` intact as one tag (no hierarchy splitting).
 * - NFC-normalizes and bounds combining marks before folding (`fold` handles Turkish i/I/ı/İ).
 * - Enforces `<= 64` UTF-8 bytes on both `display` and `tag_key`.
 */
export function normalizeTag(raw: unknown): ParsedTag | null {
  if (typeof raw !== "string" || !raw.isWellFormed() || FORBIDDEN_TAG_CHARS.test(raw)) return null;
  let s = raw.trim();
  if (s.startsWith("#")) s = s.slice(1).trim();
  if (s.length === 0) return null;
  const display = limitCombiningMarks(s.normalize("NFC"));
  if (display.length === 0) return null;
  const tag_key = fold(display);
  if (tag_key.length === 0) return null;
  if (utf8Bytes(display) > TAG_KEY_MAX_BYTES || utf8Bytes(tag_key) > TAG_KEY_MAX_BYTES) return null;
  return { tag_key, display };
}

/** GR8: normalizes a tag or tag-prefix query into its folded `tag_key`, or `null` when invalid. */
export function normalizeTagQuery(raw: unknown): string | null {
  return normalizeTag(raw)?.tag_key ?? null;
}

/**
 * GR8: extracts bounded, deduplicated frontmatter tags from an atom's parsed `doc`.
 * First spelling within the same note wins for duplicate folded `tag_key`s.
 */
export function extractFrontmatterTags(doc: unknown): ParsedTag[] {
  if (!isPlainObject(doc)) return [];
  const fields = doc.fields;
  if (!isPlainObject(fields) || !Object.hasOwn(fields, "tags")) return [];
  const rawTags = fields.tags;
  const items: unknown[] = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === "string"
      ? rawTags.split(",")
      : [];
  if (items.length === 0) return [];

  const out: ParsedTag[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (out.length >= TAGS_MAX_PER_ATOM) break;
    const parsed = normalizeTag(item);
    if (parsed === null || seen.has(parsed.tag_key)) continue;
    seen.add(parsed.tag_key);
    out.push(parsed);
  }
  return out;
}

/**
 * GR8: extracts frontmatter tags from serialized `doc` JSON. Fast-paths notes without `"tags"`.
 */
export function extractFrontmatterTagsFromDocJson(docJson: string): ParsedTag[] {
  if (!docJson.includes('"tags"')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(docJson);
  } catch {
    return [];
  }
  return extractFrontmatterTags(parsed);
}

/** Fast equality check so saves that do not change `doc.fields.tags` issue zero `atom_tag` SQL. */
export function sameParsedTags(a: readonly ParsedTag[], b: readonly ParsedTag[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  const byKey = new Map<string, string>();
  for (const t of a) byKey.set(t.tag_key, t.display);
  for (const t of b) {
    if (byKey.get(t.tag_key) !== t.display) return false;
  }
  return true;
}

/**
 * GR8: selects the winning visible display spelling by highest count, breaking ties
 * deterministically by UTF-16 code points.
 */
export function pickWinningTagDisplay(spellings: ReadonlyMap<string, number>, fallback: string): string {
  let best = "";
  let bestCount = -1;
  for (const [display, count] of spellings) {
    if (count > bestCount || (count === bestCount && display < best)) {
      best = display;
      bestCount = count;
    }
  }
  return bestCount >= 0 ? best : fallback;
}

/**
 * GR8 (Format 20): computes the set of type names that are `atom.file.markdown` or extend it
 * within `TYPE_CHAIN_MAX` steps. Shared by `backfillTagsSqlite` and `backfillTagsPg`.
 */
export function markdownTypesFromTypeRows(typeRows: readonly { name: string; doc: string }[]): Set<string> {
  const result = new Set<string>(["atom.file.markdown"]);
  const extendsByName = new Map<string, string>();
  for (const row of typeRows) {
    if (row.name.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.doc);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    const ext = parsed.extends;
    if (typeof ext === "string" && ext.length > 0) {
      extendsByName.set(row.name, ext);
    }
  }

  for (const name of extendsByName.keys()) {
    let cur: string | undefined = name;
    const seen = new Set<string>();
    for (let step = 0; step < TYPE_CHAIN_MAX && cur !== undefined; step++) {
      if (result.has(cur)) {
        result.add(name);
        break;
      }
      if (seen.has(cur)) break;
      seen.add(cur);
      cur = extendsByName.get(cur);
    }
  }
  return result;
}

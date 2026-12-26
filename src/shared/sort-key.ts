// H14 (#309, Part 3): browser-safe name sort key and code-point comparators shared by kernel, server, and shell.
//
// `sortKey(name)` folds and strips Latin/Greek/Cyrillic accents, then replaces each ASCII digit run
// `0-9` with `"0" + String.fromCodePoint(0x20 + L) + digits` where `digits` has leading zeros removed
// (`"0"` for an all-zero run) and `L = digits.length` (taken after folding). Comparing keys by
// Unicode code point (UTF-8 byte order / SQLite BINARY / PostgreSQL `COLLATE "C"`), breaking ties
// by raw `name` by code point, gives `drafts` before `Work` and `file 2` before `file 10`.

import { fold, stripFolded } from "./fold";

/** Computes the natural, accent- and case-folded sort key for an atom name. */
export function sortKey(name: string): string {
  return stripFolded(fold(name)).replace(/[0-9]+/g, run => {
    const trimmed = run.replace(/^0+/, "") || "0";
    return "0" + String.fromCodePoint(0x20 + trimmed.length) + trimmed;
  });
}

/** Compares two strings by Unicode code point (matching UTF-8 byte order, unlike JS UTF-16 `<`). */
export function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
}

/** Compares two names by `(sortKey(name), name)` in Unicode code-point (UTF-8 byte) order. */
export function compareNames(a: string, b: string): number {
  const ka = sortKey(a);
  const kb = sortKey(b);
  const keyCmp = compareCodePoints(ka, kb);
  return keyCmp !== 0 ? keyCmp : compareCodePoints(a, b);
}

/** Compares two entries from possibly different parents by `(sortKey(name), name, id)` in code-point order. */
export function compareNamesWithId(a: { name: string; id: string }, b: { name: string; id: string }): number {
  const nameCmp = compareNames(a.name, b.name);
  return nameCmp !== 0 ? nameCmp : compareCodePoints(a.id, b.id);
}

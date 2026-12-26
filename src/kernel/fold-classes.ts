// SC9: how SQLite's full-text index folds each character of the Basic Multilingual Plane,
// asked of SQLite itself. Each character is put in a table of its own three times over, and
// asked for again: the characters whose rows answer are those the index takes as one. The
// kernel's folding (`fold.ts`) gives each of them one character, the same for all of a class.
// Used by `fold.test.ts` to hold the two equal, and by `bun src/kernel/fold-classes.ts` to print
// the unpacked pairs where folding is not `toLowerCase` (packed by hand as `SAME` and `MAP` in
// `src/shared/fold.ts`).

import { Database } from "bun:sqlite";

/** The characters SQLite's trigram index takes as one with each character, by code point. */
export function foldClasses(): Map<number, number[]> {
  const db = new Database(":memory:");
  try {
    db.run("create virtual table t using fts5(x, tokenize='trigram')");
    const put = db.prepare("insert into t(rowid, x) values (?, ?)");
    db.run("begin");
    for (const cp of plane()) put.run(cp, String.fromCodePoint(cp).repeat(3));
    db.run("commit");
    const ask = db.prepare("select rowid from t where t match ?");
    const classes = new Map<number, number[]>();
    for (const cp of plane()) {
      const c = String.fromCodePoint(cp);
      classes.set(cp, (ask.all(`"${(c === '"' ? '""' : c).repeat(3)}"`) as { rowid: number }[]).map(row => row.rowid).sort((a, b) => a - b));
    }
    return classes;
  } finally {
    db.close();
  }
}

/** Every code point of the plane that is a character, from the space on. */
export function* plane(): Generator<number> {
  for (let cp = 0x20; cp <= 0xffff; cp++) if (cp < 0xd800 || cp > 0xdfff) yield cp;
}

/** `toLowerCase` of one character where it gives one, else the character. */
export const lower = (c: string): string => {
  const l = c.toLowerCase();
  return l.length === 1 ? l : c;
};

/**
 * The one character a class folds to: of the lowercases of its members that are of the class
 * themselves, the one most of them have, the first by code point where several do; else the
 * class's first character. So no two classes fold to one character.
 */
export function representative(members: number[]): string {
  const counts = new Map<number, number>();
  for (const member of members) {
    const l = lower(String.fromCodePoint(member)).codePointAt(0)!;
    if (members.includes(l)) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  const best = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  return String.fromCodePoint(best === undefined ? members[0]! : best[0]);
}

if (import.meta.main) {
  const classes = foldClasses();
  const table: [number, number][] = [];
  for (const [cp, members] of classes) {
    const want = representative(members);
    if (lower(String.fromCodePoint(cp)) !== want) table.push([cp, want.codePointAt(0)!]);
  }
  console.log(JSON.stringify(table));
}

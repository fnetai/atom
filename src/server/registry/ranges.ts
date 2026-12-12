// G14: a range of versions, read and judged by Atom itself. The platform's reader takes text
// it cannot read for a range that every version satisfies, so nothing here is left to it: a
// text is a range exactly when this reads it, and a version satisfies it as npm says, but for
// two things npm does that no reading of a range asks for: a range of several sets is here
// what its sets give together, also when one of them is `*` (npm then reads the whole as
// `*`, and gives fewer prereleases than its sets do); and the numbers of a prerelease are
// ordered exactly however long they are (npm takes two past 2^53 for equal).
//
//   range       sets joined by `||`, which may have one space on each side; at most 16
//   set         one or more comparisons, one space between two
//   comparison  a version, whole or partial, after nothing or one of = < <= > >= ^ ~
//   partial     1.2.3, 1.2, 1, with x or * for a part left open

import { order, readPre, sameNumbers, type Version } from "./versions";

export const RANGE_BYTES = 256;
export const SETS_AT_MOST = 16;

type Operator = "<" | "<=" | ">" | ">=" | "=";

interface Comparator {
  operator: Operator;
  version: Version;
}

/** The sets of a range: a version satisfies it when it satisfies every comparator of one set. */
export type Range = Comparator[][];

const NUMBER = "0|[1-9][0-9]{0,14}";
const PART = `${NUMBER}|x|\\*`;
const COMPARISON = new RegExp(`^(\\^|~|<=|>=|<|>|=)?(${PART})(?:\\.(${PART})(?:\\.(${PART})(?:-([0-9a-z.-]+))?)?)?$`);

const at = (major: number, minor: number, patch: number, pre: string[] = []): Version => ({ major, minor, patch, pre });
/** Below every version of these numbers, their prereleases too: `-0` is the first prerelease there is. */
const before = (major: number, minor: number, patch: number): Comparator => ({ operator: "<", version: at(major, minor, patch, ["0"]) });
const from = (major: number, minor: number, patch: number, pre: string[] = []): Comparator => ({ operator: ">=", version: at(major, minor, patch, pre) });
const ANY: Comparator[] = [from(0, 0, 0)];
const NONE: Comparator[] = [before(0, 0, 0)];

const open = (part: string | undefined): boolean => part === undefined || part === "x" || part === "*";

/** One comparison as the comparators it stands for, as npm reads it, or null when it is none. */
function readComparison(text: string): Comparator[] | null {
  const found = COMPARISON.exec(text);
  if (found === null) return null;
  const sign = found[1] ?? "";
  const [anyMajor, anyMinor, anyPatch] = [open(found[2]), open(found[3]), open(found[4])];
  // After a part left open, only parts left open; a prerelease only of a version that is whole.
  if ((anyMajor && !anyMinor) || (anyMinor && !anyPatch)) return null;
  const pre = found[5] === undefined ? [] : readPre(found[5]);
  if (pre === null || (anyPatch && found[5] !== undefined)) return null;
  const major = anyMajor ? 0 : Number(found[2]);
  const minor = anyMinor ? 0 : Number(found[3]);
  const patch = anyPatch ? 0 : Number(found[4]);

  if (sign === "^") {
    if (anyMajor) return ANY;
    if (anyMinor) return [from(major, 0, 0), before(major + 1, 0, 0)];
    if (anyPatch) return major === 0 ? [from(0, minor, 0), before(0, minor + 1, 0)] : [from(major, minor, 0), before(major + 1, 0, 0)];
    if (major > 0) return [from(major, minor, patch, pre), before(major + 1, 0, 0)];
    return minor > 0 ? [from(0, minor, patch, pre), before(0, minor + 1, 0)] : [from(0, 0, patch, pre), before(0, 0, patch + 1)];
  }
  if (sign === "~") {
    if (anyMajor) return ANY;
    if (anyMinor) return [from(major, 0, 0), before(major + 1, 0, 0)];
    return [from(major, minor, patch, pre), before(major, minor + 1, 0)];
  }
  if (!anyPatch) return [{ operator: sign === "" ? "=" : (sign as Operator), version: at(major, minor, patch, pre) }];
  // A partial version after a comparison's sign, or after none.
  if (anyMajor) return sign === "<" || sign === ">" ? NONE : ANY;
  const next = anyMinor ? ([major + 1, 0, 0] as const) : ([major, minor + 1, 0] as const);
  switch (sign) {
    case ">":
      return [from(...next)];
    case ">=":
      return [from(major, minor, 0)];
    case "<":
      return [before(major, minor, 0)];
    case "<=":
      return [before(...next)];
    default:
      return [from(major, minor, 0), before(...next)];
  }
}

/** G14: the range a text is, or null: at most 256 bytes, at most 16 sets. */
export function readRange(text: string): Range | null {
  if (text.length === 0 || text.length > RANGE_BYTES) return null;
  const sets = text.split("||");
  if (sets.length > SETS_AT_MOST) return null;
  const range: Range = [];
  for (let i = 0; i < sets.length; i++) {
    // `||` may have one space on each side, and no other space stands anywhere but between two comparisons.
    let set = sets[i]!;
    if (i > 0 && set.startsWith(" ")) set = set.slice(1);
    if (i < sets.length - 1 && set.endsWith(" ")) set = set.slice(0, -1);
    const comparators: Comparator[] = [];
    for (const comparison of set.split(" ")) {
      const read = readComparison(comparison);
      if (read === null) return null;
      comparators.push(...read);
    }
    // As npm reads it: "at least 0.0.0" asks nothing, so it is no comparator: beside a
    // comparator that names a prerelease of 0.0.0, it does not keep that prerelease out.
    range.push(comparators.filter(comparator => !asksNothing(comparator)));
  }
  return range;
}

function asksNothing(comparator: Comparator): boolean {
  const { major, minor, patch, pre } = comparator.version;
  return comparator.operator === ">=" && major === 0 && minor === 0 && patch === 0 && pre.length === 0;
}

function holds(version: Version, comparator: Comparator): boolean {
  const compared = order(version, comparator.version);
  switch (comparator.operator) {
    case "<":
      return compared < 0;
    case "<=":
      return compared <= 0;
    case ">":
      return compared > 0;
    case ">=":
      return compared >= 0;
    default:
      return compared === 0;
  }
}

/**
 * G14: whether a version satisfies a range. A prerelease satisfies a set only when the set
 * names a prerelease of the same `x.y.z`: a range that speaks of no prerelease gives none.
 */
export function satisfies(version: Version, range: Range): boolean {
  return range.some(set => {
    if (!set.every(comparator => holds(version, comparator))) return false;
    return version.pre.length === 0 || set.some(comparator => comparator.version.pre.length > 0 && sameNumbers(comparator.version, version));
  });
}

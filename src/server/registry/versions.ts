// G3: a version is a semantic version, exact: `x.y.z` and an optional prerelease, no build
// part, no `v`. Read and ordered here, by Atom itself: no two versions that G3 takes are
// equal in precedence, so the order of versions is an order of their names.

/** G3: a number of a version has at most this many digits, so it is a whole number a double holds exactly. */
const NUMBER = "0|[1-9][0-9]{0,14}";
const PRE_PART = "[0-9a-z-]+";
const VERSION = new RegExp(`^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${PRE_PART}(?:\\.${PRE_PART}){0,9}))?$`);

export const VERSION_BYTES = 64;

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** The parts of the prerelease, none when it has none. */
  pre: string[];
}

const DIGITS = /^[0-9]+$/;

/** A part of a prerelease: one of digits alone has no leading zeros. */
function prePart(part: string): boolean {
  return !DIGITS.test(part) || part === "0" || !part.startsWith("0");
}

/** The parts of a prerelease as G3 takes it, or null. */
export function readPre(text: string): string[] | null {
  const parts = text.split(".");
  return parts.length <= 10 && parts.every(part => /^[0-9a-z-]+$/.test(part) && prePart(part)) ? parts : null;
}

/** G3: the version a text is, or null. */
export function readVersion(text: string): Version | null {
  if (text.length > VERSION_BYTES) return null;
  const found = VERSION.exec(text);
  if (found === null) return null;
  const pre = found[4] === undefined ? [] : readPre(found[4]);
  if (pre === null) return null;
  return { major: Number(found[1]), minor: Number(found[2]), patch: Number(found[3]), pre };
}

export function writeVersion(version: Version): string {
  const numbers = `${version.major}.${version.minor}.${version.patch}`;
  return version.pre.length === 0 ? numbers : `${numbers}-${version.pre.join(".")}`;
}

/** Two parts of a prerelease: digits alone come before the others, and are ordered as numbers, however long. */
function orderPart(a: string, b: string): number {
  const an = DIGITS.test(a);
  const bn = DIGITS.test(b);
  if (an && bn) return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0;
  if (an !== bn) return an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The precedence of semantic versions: below zero when `a` comes before `b`. */
export function order(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  // A version without a prerelease comes after every prerelease of it.
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === 0 ? (b.pre.length === 0 ? 0 : 1) : -1;
  for (let i = 0; i < a.pre.length && i < b.pre.length; i++) {
    const parts = orderPart(a.pre[i]!, b.pre[i]!);
    if (parts !== 0) return parts;
  }
  return a.pre.length - b.pre.length;
}

export function sameNumbers(a: Version, b: Version): boolean {
  return a.major === b.major && a.minor === b.minor && a.patch === b.patch;
}

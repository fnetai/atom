// G3, G14: versions and ranges as Atom reads them itself, held against the platform's reader
// for every text both take: Atom judges a range alone because the platform takes what it
// cannot read for a range that everything satisfies, not because it reads ranges otherwise.

import { describe, expect, test } from "bun:test";
import { readRange, satisfies } from "./registry/ranges";
import { order, readVersion, writeVersion } from "./registry/versions";

const VERSIONS = [
  "0.0.0", "0.0.1", "0.0.2", "0.1.0", "0.1.5", "0.2.0", "0.2.3", "0.2.4", "0.3.0", "0.9.9", "1.0.0", "1.0.1", "1.1.0", "1.2.0", "1.2.3", "1.2.4", "1.3.0", "1.9.0", "1.10.0", "2.0.0", "2.0.1", "2.1.0", "3.0.0", "10.0.0",
  "0.0.0-0", "0.0.0-alpha", "0.0.0-beta.2", "0.0.1-alpha", "0.2.3-beta.2", "0.2.4-0", "0.3.0-0", "1.0.0-0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1",
  "1.2.3-0", "1.2.3-alpha", "1.2.3-beta.2", "1.2.3-rc.1", "1.2.4-0", "1.3.0-0", "1.3.0-rc.1", "2.0.0-0", "2.0.0-alpha", "2.0.0-rc.1", "2.1.0-beta.1", "3.0.0-0",
];

const PARTIALS = ["*", "x", "0", "1", "2", "0.0", "0.2", "1.2", "1.x", "1.*", "1.2.x", "0.0.x", "0.0.1", "0.2.3", "1.0.0", "1.2.3", "2.0.0", "1.x.x", "0.x", "0.0.0", "1.2.3-beta.2", "1.2.3-0", "0.2.3-beta.2", "1.0.0-alpha", "2.0.0-0", "1.3.0-rc.1", "0.0.1-alpha"];
const SIGNS = ["", "=", "<", "<=", ">", ">=", "^", "~"];
const COMPARISONS = SIGNS.flatMap(sign => PARTIALS.map(partial => `${sign}${partial}`));
const SETS = [
  ">=1.2.0 <2.0.0", ">1.2.3 <=2.0.0", ">=1.0.0-alpha <1.0.0", ">=1.2.3-alpha <1.2.4", ">=0.2.3-beta.2 <0.3.0", "^1.2.0 <1.3.0", "~1.2.3 >=1.2.4", ">=1 <2", ">0 <1", ">=1.2.3-0 <2.0.0-0", "^1.2.3-beta.2 <1.2.3", "<2.0.0-rc.1 >=2.0.0-0", "1.x >=1.2", "* >=2",
  "^1.2.3 ^1.2.4", ">=2.1.0-beta.1 <3", "^0.0.1-alpha <0.0.2",
  // What a partial version or a caret ends before is the first prerelease of the next: no prerelease of 2.0.0 is below it.
  "<2 >=2.0.0-0", "^1 >=2.0.0-0", "1.x >=2.0.0-0", "~1.2 >=1.3.0-0", "<=1.2 >=1.3.0-0", "^0.2.3 >=0.3.0-0",
  // "At least 0.0.0" asks nothing: beside a comparator that names a prerelease of 0.0.0 it does not keep it out.
  ">=0.0.0-alpha *", "^0 0.0.0-beta.2", "<0.0.0-gamma >=0.0", ">=0.0.0-0 x", "0.x >=0.0.0-alpha", "^0.0.0 >=0.0.0-0", ">=0 <0.0.1-0 >=0.0.0-alpha", "~0 >=0.0.0-beta", ">=0.0.0 0.0.0-alpha",
];
const RANGES = [...COMPARISONS, ...SETS, "^1 || ^3", "<1.0.0 || >=2.0.0", "1.2.3||2.0.0", "^0.2.3 || ~1.2.0 || 3", "1.2.3-beta.2 || ^2.0.0-0", "<0.1 || >=1.0.0-alpha <1.0.0 || 10"];

describe("the registry: versions and ranges", () => {
  test("G3 a version is read whole, written as it was, and ordered by the precedence of semantic versions", () => {
    for (const text of VERSIONS) expect(writeVersion(readVersion(text)!)).toBe(text);
    // The order of semver.org, 11.4.
    const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
    for (let i = 0; i < ordered.length; i++) {
      for (let j = 0; j < ordered.length; j++) expect(Math.sign(order(readVersion(ordered[i]!)!, readVersion(ordered[j]!)!))).toBe(Math.sign(i - j));
    }
    // As the platform orders them, for every pair; and no two versions are equal in precedence.
    for (const a of VERSIONS) {
      for (const b of VERSIONS) {
        const ours = Math.sign(order(readVersion(a)!, readVersion(b)!));
        expect({ a, b, ours }).toEqual({ a, b, ours: Bun.semver.order(a, b) });
        expect(ours === 0).toBe(a === b);
      }
    }
    // Digits alone are ordered as numbers however long they are, also past what a double holds; a number of a version has 15 digits at most.
    const long = (digits: string) => readVersion(`1.0.0-${digits}`)!;
    expect(order(long("9007199254740993"), long("9007199254740992"))).toBeGreaterThan(0);
    expect(order(long("99999999999999999999"), long("100000000000000000000"))).toBeLessThan(0);
    expect(order(long("100000000000000000000"), long("a"))).toBeLessThan(0);
    expect(order(readVersion("999999999999999.0.0")!, readVersion("999999999999998.999999999999999.0")!)).toBeGreaterThan(0);
    expect(readVersion("1000000000000000.0.0")).toBeNull();
  });

  test("G14 a version satisfies a range as the platform says, for every range both read", () => {
    let asked = 0;
    for (const text of RANGES) {
      const range = readRange(text);
      expect({ text, read: range !== null }).toEqual({ text, read: true });
      for (const version of VERSIONS) {
        asked++;
        expect({ text, version, ours: satisfies(readVersion(version)!, range!) }).toEqual({ text, version, ours: Bun.semver.satisfies(version, text) });
      }
    }
    expect(asked).toBeGreaterThan(10_000);
  });

  test("G14 what a comparison stands for, as npm reads it", () => {
    const gives = (range: string) => VERSIONS.filter(version => satisfies(readVersion(version)!, readRange(range)!));
    const between = (low: string, high: string) => VERSIONS.filter(version => !version.includes("-") && order(readVersion(version)!, readVersion(low)!) >= 0 && order(readVersion(version)!, readVersion(high)!) < 0);
    expect(gives("^1.2.3")).toEqual(between("1.2.3", "2.0.0"));
    expect(gives("^0.2.3")).toEqual(between("0.2.3", "0.3.0"));
    expect(gives("^0.0.1")).toEqual(["0.0.1"]);
    expect(gives("^0.0")).toEqual(between("0.0.0", "0.1.0"));
    expect(gives("^0")).toEqual(between("0.0.0", "1.0.0"));
    expect(gives("~1.2.3")).toEqual(between("1.2.3", "1.3.0"));
    expect(gives("~1")).toEqual(between("1.0.0", "2.0.0"));
    expect(gives("1.2")).toEqual(between("1.2.0", "1.3.0"));
    expect(gives(">1.2")).toEqual(between("1.3.0", "999.0.0"));
    expect(gives("<=1.2")).toEqual(between("0.0.0", "1.3.0"));
    expect(gives("<1.2")).toEqual(between("0.0.0", "1.2.0"));
    expect(gives(">1")).toEqual(between("2.0.0", "999.0.0"));
    expect(gives("*")).toEqual(VERSIONS.filter(version => !version.includes("-")));
    expect(gives("<*")).toEqual([]);
    expect(gives(">x")).toEqual([]);
    // A prerelease only where the set names a prerelease of the same x.y.z.
    expect(gives("^1.2.3-beta.2")).toEqual(["1.2.3", "1.2.4", "1.3.0", "1.9.0", "1.10.0", "1.2.3-beta.2", "1.2.3-rc.1"]);
    expect(gives(">=1.2.3-0 <1.2.4")).toEqual(["1.2.3", "1.2.3-0", "1.2.3-alpha", "1.2.3-beta.2", "1.2.3-rc.1"]);
    expect(gives("1.2.3-rc.1")).toEqual(["1.2.3-rc.1"]);
    expect(gives(">=1.0.0 || >=1.3.0-0 <1.3.0")).toContain("1.3.0-rc.1");
    expect(gives(">=1.0.0 || >=1.3.0-0 <1.3.0")).not.toContain("2.0.0-alpha");
    // Where Atom does not read as npm does. A range of several sets is what its sets give together, also when one is `*`:
    // npm reads the whole as `*` then, and would not give this prerelease, which the first set alone gives.
    expect(gives(">=1.3.0-rc.1 <1.3.0 || *")).toContain("1.3.0-rc.1");
    expect(gives(">=1.3.0-rc.1 <1.3.0")).toEqual(["1.3.0-rc.1"]);
    // And the numbers of a prerelease are ordered exactly however long: npm takes these two for equal.
    expect(satisfies(readVersion("1.0.0-9007199254740993")!, readRange("1.0.0-9007199254740992")!)).toBe(false);
    expect(satisfies(readVersion("1.0.0-9007199254740993")!, readRange(">1.0.0-9007199254740992")!)).toBe(true);
  });

  test("G14 a text is a range exactly when Atom reads it", () => {
    for (const text of ["", " ", "not a range", "latest", "v1", "=v1.2.3", "1.2.3 - 2.0.0", "~>1", "1.2.3+b", "> 1", "^ 1", "1  2", " 1", "1 ", "1 ||", "||1", "1||||2", "1 ||  2", "1  || 2", "1.X", "1.x.3", "*.1", "x.1", "1.*.3", "1.2.x-rc", "1.2-rc", "1-rc", "01", "1.02", "1.2.3-01", "1.2.3-RC", "1.2.3-a..b", ">=<1", "==1", "!=1", "1,2", "1.2.3.4", "1.", ".1", "^", ">=", "1000000000000000", "1.2.3-a.b.c.d.e.f.g.h.i.j.k", "١.٢.٣", "1.2.3\n", "1.2.3\t2"]) {
      expect({ text, read: readRange(text) !== null }).toEqual({ text, read: false });
    }
    // The platform takes some of these for a range that everything satisfies: why Atom reads a range itself.
    expect(Bun.semver.satisfies("1.2.3", "not a range")).toBe(true);
    for (const text of ["1", "1||2", "1 || 2", "1 ||2", "1|| 2", ">=1 <2", "1.2.3-a.b.c.d.e.f.g.h.i.j", "999999999999999"]) expect({ text, read: readRange(text) !== null }).toEqual({ text, read: true });
    // At most 256 bytes and 16 sets.
    expect(readRange(Array.from({ length: 16 }, (_, i) => i).join("||"))).not.toBeNull();
    expect(readRange(Array.from({ length: 17 }, (_, i) => i).join("||"))).toBeNull();
    const long = (bytes: number) => `>=1${" <9".repeat((bytes - 3) / 3)}`;
    expect(long(255).length).toBe(255);
    expect(readRange(long(255))).not.toBeNull();
    expect(readRange(`${long(255)}0`)).not.toBeNull();
    expect(readRange(`${long(255)}00`)).toBeNull();
  });
});

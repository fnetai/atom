// H14, SC9, SR1, ST19 (#309): verifies the compact shared folding table matches every one of the
// 197 UNLIKE pairs + Turkish entries, keeps `FOLDING` unchanged, and orders hard names cleanly.

import { describe, expect, test } from "bun:test";
import { FOLDING, SORTING } from "../kernel/fold";
import { FOLD_TABLE, fold, strip, stripFolded } from "./fold";
import { compareCodePoints, compareNames, sortByName, sortKey } from "./sort-key";

// Exact 197 UNLIKE pairs previously written inline in `src/kernel/fold.ts` (before compact SAME/MAP packing).
const ORIGINAL_UNLIKE: readonly (readonly [number, number])[] = [[0xb5,0x3bc],[0x17f,0x73],[0x345,0x3b9],[0x37f,0x37f],[0x3c2,0x3c3],[0x3d0,0x3b2],[0x3d1,0x3b8],[0x3d5,0x3c6],[0x3d6,0x3c0],[0x3f0,0x3ba],[0x3f1,0x3c1],[0x3f5,0x3b5],[0x528,0x528],[0x52a,0x52a],[0x52c,0x52c],[0x52e,0x52e],[0x13a0,0x13a0],[0x13a1,0x13a1],[0x13a2,0x13a2],[0x13a3,0x13a3],[0x13a4,0x13a4],[0x13a5,0x13a5],[0x13a6,0x13a6],[0x13a7,0x13a7],[0x13a8,0x13a8],[0x13a9,0x13a9],[0x13aa,0x13aa],[0x13ab,0x13ab],[0x13ac,0x13ac],[0x13ad,0x13ad],[0x13ae,0x13ae],[0x13af,0x13af],[0x13b0,0x13b0],[0x13b1,0x13b1],[0x13b2,0x13b2],[0x13b3,0x13b3],[0x13b4,0x13b4],[0x13b5,0x13b5],[0x13b6,0x13b6],[0x13b7,0x13b7],[0x13b8,0x13b8],[0x13b9,0x13b9],[0x13ba,0x13ba],[0x13bb,0x13bb],[0x13bc,0x13bc],[0x13bd,0x13bd],[0x13be,0x13be],[0x13bf,0x13bf],[0x13c0,0x13c0],[0x13c1,0x13c1],[0x13c2,0x13c2],[0x13c3,0x13c3],[0x13c4,0x13c4],[0x13c5,0x13c5],[0x13c6,0x13c6],[0x13c7,0x13c7],[0x13c8,0x13c8],[0x13c9,0x13c9],[0x13ca,0x13ca],[0x13cb,0x13cb],[0x13cc,0x13cc],[0x13cd,0x13cd],[0x13ce,0x13ce],[0x13cf,0x13cf],[0x13d0,0x13d0],[0x13d1,0x13d1],[0x13d2,0x13d2],[0x13d3,0x13d3],[0x13d4,0x13d4],[0x13d5,0x13d5],[0x13d6,0x13d6],[0x13d7,0x13d7],[0x13d8,0x13d8],[0x13d9,0x13d9],[0x13da,0x13da],[0x13db,0x13db],[0x13dc,0x13dc],[0x13dd,0x13dd],[0x13de,0x13de],[0x13df,0x13df],[0x13e0,0x13e0],[0x13e1,0x13e1],[0x13e2,0x13e2],[0x13e3,0x13e3],[0x13e4,0x13e4],[0x13e5,0x13e5],[0x13e6,0x13e6],[0x13e7,0x13e7],[0x13e8,0x13e8],[0x13e9,0x13e9],[0x13ea,0x13ea],[0x13eb,0x13eb],[0x13ec,0x13ec],[0x13ed,0x13ed],[0x13ee,0x13ee],[0x13ef,0x13ef],[0x13f0,0x13f0],[0x13f1,0x13f1],[0x13f2,0x13f2],[0x13f3,0x13f3],[0x13f4,0x13f4],[0x13f5,0x13f5],[0x1c89,0x1c89],[0x1c90,0x1c90],[0x1c91,0x1c91],[0x1c92,0x1c92],[0x1c93,0x1c93],[0x1c94,0x1c94],[0x1c95,0x1c95],[0x1c96,0x1c96],[0x1c97,0x1c97],[0x1c98,0x1c98],[0x1c99,0x1c99],[0x1c9a,0x1c9a],[0x1c9b,0x1c9b],[0x1c9c,0x1c9c],[0x1c9d,0x1c9d],[0x1c9e,0x1c9e],[0x1c9f,0x1c9f],[0x1ca0,0x1ca0],[0x1ca1,0x1ca1],[0x1ca2,0x1ca2],[0x1ca3,0x1ca3],[0x1ca4,0x1ca4],[0x1ca5,0x1ca5],[0x1ca6,0x1ca6],[0x1ca7,0x1ca7],[0x1ca8,0x1ca8],[0x1ca9,0x1ca9],[0x1caa,0x1caa],[0x1cab,0x1cab],[0x1cac,0x1cac],[0x1cad,0x1cad],[0x1cae,0x1cae],[0x1caf,0x1caf],[0x1cb0,0x1cb0],[0x1cb1,0x1cb1],[0x1cb2,0x1cb2],[0x1cb3,0x1cb3],[0x1cb4,0x1cb4],[0x1cb5,0x1cb5],[0x1cb6,0x1cb6],[0x1cb7,0x1cb7],[0x1cb8,0x1cb8],[0x1cb9,0x1cb9],[0x1cba,0x1cba],[0x1cbd,0x1cbd],[0x1cbe,0x1cbe],[0x1cbf,0x1cbf],[0x1e9b,0x1e61],[0x1fbe,0x3b9],[0x2c2f,0x2c2f],[0xa698,0xa698],[0xa69a,0xa69a],[0xa796,0xa796],[0xa798,0xa798],[0xa79a,0xa79a],[0xa79c,0xa79c],[0xa79e,0xa79e],[0xa7ab,0xa7ab],[0xa7ac,0xa7ac],[0xa7ad,0xa7ad],[0xa7ae,0xa7ae],[0xa7b0,0xa7b0],[0xa7b1,0xa7b1],[0xa7b2,0xa7b2],[0xa7b3,0xa7b3],[0xa7b4,0xa7b4],[0xa7b6,0xa7b6],[0xa7b8,0xa7b8],[0xa7ba,0xa7ba],[0xa7bc,0xa7bc],[0xa7be,0xa7be],[0xa7c0,0xa7c0],[0xa7c2,0xa7c2],[0xa7c4,0xa7c4],[0xa7c5,0xa7c5],[0xa7c6,0xa7c6],[0xa7c7,0xa7c7],[0xa7c9,0xa7c9],[0xa7cb,0xa7cb],[0xa7cc,0xa7cc],[0xa7ce,0xa7ce],[0xa7d0,0xa7d0],[0xa7d2,0xa7d2],[0xa7d4,0xa7d4],[0xa7d6,0xa7d6],[0xa7d8,0xa7d8],[0xa7da,0xa7da],[0xa7dc,0xa7dc],[0xa7dd,0xa7dd],[0xa7e2,0xa7e2],[0xa7f5,0xa7f5],[0xab6c,0xab6c],[0xab6d,0xab6d],[0xfffe,0xfffd],[0xffff,0xfffd]];

describe("shared fold and sortKey (#309, Part 3)", () => {
  test("compact FOLD_TABLE holds the exact 197 UNLIKE pairs plus Turkish ı/İ -> i", () => {
    expect(ORIGINAL_UNLIKE).toHaveLength(197);
    const expected = new Map<number, string>(ORIGINAL_UNLIKE.map(([from, to]) => [from, String.fromCodePoint(to)]));
    expected.set(0x131, "i");
    expected.set(0x130, "i");
    expect(FOLD_TABLE.size).toBe(199);

    for (const [cp, want] of expected) {
      expect(FOLD_TABLE.get(cp)).toBe(want);
    }
    for (const [cp, got] of FOLD_TABLE) {
      expect(got).toBe(expected.get(cp)!);
    }
  });

  test("FOLDING fingerprint covers SR1 separator normalization and SC9 combining-mark cap; SORTING is 16 hex chars", () => {
    expect(FOLDING).toBe("5011847510f7bb8e");
    expect(SORTING).toMatch(/^[0-9a-f]{16}$/);
  });

  test("fold and stripFolded match NFC/NFD, Turkish i, and keep ß/æ/ø and non-Latin scripts", () => {
    expect(fold("Café")).toBe(fold("Cafe\u0301"));
    expect(strip("Café")).toBe("cafe");
    expect(strip("Cafe\u0301")).toBe("cafe");
    expect(fold("İIıi")).toBe("iiii");
    expect(strip("ß æ ø")).toBe("ß æ ø");
    expect(stripFolded(fold("ΑΒΓΔάέή"))).toBe("αβγδαεη");
  });

  test("sortKey orders capitals, accents, Turkish i, digits of any length, full-width, emoji, U+FFFF, and U+10000", () => {
    expect(compareNames("drafts", "Work")).toBeLessThan(0);
    expect(compareNames("file 2", "file 10")).toBeLessThan(0);
    expect(compareNames("0", "00")).toBeLessThan(0);
    expect(compareNames("02", "2")).toBeLessThan(0);
    expect(compareNames("file 02", "file 10")).toBeLessThan(0);
    expect(compareNames("Alpha", "alpha")).toBeLessThan(0);
    expect(compareNames("Cafe\u0301", "Café")).toBeLessThan(0); // equal key, raw code-point tie-break: 'e' < 'é'
    expect(compareNames("ı", "İ")).toBeGreaterThan(0); // equal key 'i': U+0131 > U+0130
    expect(compareNames("I", "i")).toBeLessThan(0);
    expect(compareNames("file " + "9".repeat(199), "file " + "9".repeat(200))).toBeLessThan(0);
    expect(compareNames("\uffff", "\u{10000}")).toBeLessThan(0);

    // Code-point comparison matches UTF-8 bytes beyond U+FFFF (unlike JS UTF-16 `<`).
    expect("\uffff" < "\u{10000}").toBe(false);
    expect(compareCodePoints("\uffff", "\u{10000}")).toBeLessThan(0);
    expect(compareCodePoints(sortKey("\uffff"), sortKey("\u{10000}"))).toBeLessThan(0);

    // Non-ASCII digits stay characters rather than ASCII digit runs.
    expect(sortKey("٢")).toBe("٢");
    expect(sortKey("２")).toBe("２");

    // 255-byte ASCII digits and 500-digit synthetic run stay well-formed, NUL-free, far below surrogates.
    const longDigits = "9".repeat(255);
    const kDigits = sortKey(longDigits);
    expect(kDigits.includes("\u0000")).toBe(false);
    expect(kDigits.isWellFormed()).toBe(true);
    expect(kDigits.codePointAt(1)).toBe(0x20 + 255);
    expect(kDigits.codePointAt(1)!).toBeLessThan(0xd800);

    const k500 = sortKey("9".repeat(500));
    expect(k500.codePointAt(1)).toBe(0x20 + 500);
    expect(k500.codePointAt(1)!).toBeLessThan(0xd800);
    expect(k500.isWellFormed()).toBe(true);
    expect(k500.includes("\u0000")).toBe(false);

    // Full-width / combining characters expanding after fold stay safe and well-formed.
    const multi = "İ".repeat(127); // 254 UTF-8 bytes -> folds to 127 'i's
    expect(sortKey(multi).isWellFormed()).toBe(true);
    expect(sortKey(multi).includes("\u0000")).toBe(false);

    // 255-byte string of digits & characters that keep length bounded: L <= 255 -> 0x20 + L <= 0x11F.
    const names = [
      "Work",
      "drafts",
      "file 10",
      "file 2",
      "file 02",
      "file 0",
      "file 00",
      "Café",
      "Cafe\u0301",
      "alpha",
      "Alpha",
      "ı",
      "İ",
      "I",
      "i",
      "ß",
      "æ",
      "ø",
      "ａｂ",
      "😀",
      "\uffff",
      "\u{10000}",
    ];
    const sorted = [...names].sort(compareNames);
    expect(sorted.indexOf("drafts")).toBeLessThan(sorted.indexOf("Work"));
    expect(sorted.indexOf("file 0")).toBeLessThan(sorted.indexOf("file 00"));
    expect(sorted.indexOf("file 00")).toBeLessThan(sorted.indexOf("file 02"));
    expect(sorted.indexOf("file 02")).toBeLessThan(sorted.indexOf("file 2"));
    expect(sorted.indexOf("file 2")).toBeLessThan(sorted.indexOf("file 10"));
    expect(sorted.indexOf("\uffff")).toBeLessThan(sorted.indexOf("\u{10000}"));
    for (const n of names) {
      const k = sortKey(n);
      expect(k.includes("\u0000")).toBe(false);
      expect(k.isWellFormed()).toBe(true);
    }

    // sortByName computes sortKey strictly once per row, breaks ties by raw name then id, and supports leading comparators.
    let keyCalls = 0;
    const rows = [
      { name: "file 10", id: "a", group: 1 },
      { name: "file 2", id: "b", group: 1 },
      { name: "file 2", id: "a", group: 1 },
      { name: "Work", id: "c", group: 0 },
      { name: "drafts", id: "d", group: 0 },
    ];
    sortByName(rows, r => r.name, r => r.id, {
      before: (a, b) => a.group - b.group,
      keyOf: name => {
        keyCalls++;
        return sortKey(name);
      },
    });
    expect(keyCalls).toBe(rows.length);
    expect(rows.map(r => `${r.group}:${r.name}:${r.id}`)).toEqual([
      "0:drafts:d",
      "0:Work:c",
      "1:file 2:a",
      "1:file 2:b",
      "1:file 10:a",
    ]);

    // 50 rows still call sortKey strictly once per row (never O(n log n)).
    let bulkCalls = 0;
    const bulkRows = Array.from({ length: 50 }, (_, i) => ({
      name: `item ${50 - i}`,
      id: String(i).padStart(3, "0"),
    }));
    sortByName(bulkRows, r => r.name, r => r.id, {
      keyOf: name => {
        bulkCalls++;
        return sortKey(name);
      },
    });
    expect(bulkCalls).toBe(50);
    expect(bulkRows[0]!.name).toBe("item 1");
    expect(bulkRows[49]!.name).toBe("item 50");
  });

  test("ST19: computeSorting changes whenever any input changes", async () => {
    const { release } = await import("node:os");
    const { computeSorting, FOLDING, SORTING } = await import("../kernel/fold");
    expect(SORTING).toBe(
      computeSorting({
        version: "v1",
        folding: FOLDING,
        unicode: process.versions.unicode ?? "",
        icu: process.versions.icu ?? "",
        darwinRelease: process.platform === "darwin" ? release() : undefined,
      }),
    );
    const base = { version: "v1", folding: "f1", unicode: "15.1", icu: "74.1", darwinRelease: "24.0.0" };
    const h0 = computeSorting(base);
    expect(computeSorting({ ...base, version: "v2" })).not.toBe(h0);
    expect(computeSorting({ ...base, folding: "f2" })).not.toBe(h0);
    expect(computeSorting({ ...base, unicode: "16.0" })).not.toBe(h0);
    expect(computeSorting({ ...base, icu: "75.1" })).not.toBe(h0);
    expect(computeSorting({ ...base, darwinRelease: "25.0.0" })).not.toBe(h0);
    expect(computeSorting({ ...base, darwinRelease: undefined })).not.toBe(h0);
  });
});

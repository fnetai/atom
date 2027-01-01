// SC9, SR1, GR1: verifies the browser-safe `src/shared/fold.ts` matches `src/kernel/fold.ts`
// across Turkish I/ı/İ/i, accents, ß, full-width, astral characters, and long combining runs,
// keeps zero Node/Bun dependencies, and leaves `FOLDING` unchanged.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FOLDING,
  fold as kernelFold,
  foldChar as kernelFoldChar,
  limitCombiningMarks as kernelLimitMarks,
  strip as kernelStrip,
  stripFolded as kernelStripFolded,
} from "../kernel/fold";
import {
  fold as sharedFold,
  foldChar as sharedFoldChar,
  limitCombiningMarks as sharedLimitMarks,
  MAX_COMBINING_MARKS,
  strip as sharedStrip,
  stripFolded as sharedStripFolded,
} from "./fold";

const PARITY_SAMPLES: readonly string[] = [
  "",
  "Plan",
  "plan",
  "I",
  "ı",
  "İ",
  "i",
  "ISTANBUL",
  "İstanbul",
  "istanbul",
  "ıstanbul",
  "IĞDIR",
  "ığdır",
  "İzmir",
  "ısparta",
  "Café",
  "Cafe\u0301",
  "résumé",
  "naïve",
  "ΑΒΓΔάέήίόύώ",
  "Привет мир",
  "straße",
  "Straße",
  "ẞ",
  "ß æ ø",
  "Ｐｌａｎ",
  "ＡＢＣ０１２３",
  "Ｆｕｌｌｗｉｄｔｈ Ｉ İ ı i",
  "𐐀𐐨",
  "Plan 📝",
  `a${"\u0301".repeat(MAX_COMBINING_MARKS - 1)}`,
  `a${"\u0301".repeat(MAX_COMBINING_MARKS)}`,
  `a${"\u0301".repeat(MAX_COMBINING_MARKS + 1)}`,
  `a${"\u0301".repeat(64)}`,
  `e${"\u0301".repeat(120)}`,
  `\u05e9${"\u0301".repeat(64)}`,
  `a${"\u0344".repeat(20)}`,
];

describe("shared pure fold parity", () => {
  test("src/shared/fold.ts stays browser-safe with zero imports", () => {
    const src = readFileSync(join(import.meta.dir, "fold.ts"), "utf8");
    expect(src).not.toMatch(/^\s*(?:import|export\s+.*\s+from)\s+/m);
    expect(src).not.toMatch(/\bnode:|\bBun\.|\bprocess\./);
  });

  test("FOLDING fingerprint stays unchanged", () => {
    expect(FOLDING).toBe("5011847510f7bb8e");
  });

  test("kernel re-exports the exact same pure helpers", () => {
    expect(kernelFold).toBe(sharedFold);
    expect(kernelFoldChar).toBe(sharedFoldChar);
    expect(kernelLimitMarks).toBe(sharedLimitMarks);
    expect(kernelStrip).toBe(sharedStrip);
    expect(kernelStripFolded).toBe(sharedStripFolded);
  });

  test("shared and kernel agree on Turkish I/ı/İ/i, accents, ß, full-width, and long combining runs", () => {
    for (const sample of PARITY_SAMPLES) {
      const sf = sharedFold(sample);
      const kf = kernelFold(sample);
      expect(sf).toBe(kf);
      expect(sharedFold(sf)).toBe(sf);
      expect(sharedStrip(sample)).toBe(kernelStrip(sample));
      expect(sharedStripFolded(sf)).toBe(kernelStripFolded(kf));
      expect(sharedLimitMarks(sample)).toBe(kernelLimitMarks(sample));
    }

    expect(sharedFold("I")).toBe("i");
    expect(sharedFold("ı")).toBe("i");
    expect(sharedFold("İ")).toBe("i");
    expect(sharedFold("i")).toBe("i");
    expect(sharedFold("Café")).toBe(sharedFold("Cafe\u0301"));
    expect(sharedFold("Ｐｌａｎ")).toBe("ｐｌａｎ");
    expect(sharedFold("straße")).toBe("straße");
    expect(sharedFold("a" + "\u0301".repeat(64)).length).toBeLessThanOrEqual(MAX_COMBINING_MARKS + 1);
  });
});

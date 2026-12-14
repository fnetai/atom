// SC9: the kernel's folding is SQLite's full-text index's, character for character, over the
// Basic Multilingual Plane, on the SQLite this Atom runs with (macOS's own, or Bun's on Linux).

import { describe, expect, test } from "bun:test";
import { fold, foldChar } from "./fold";
import { foldClasses } from "./fold-classes";

describe("the folding of names (SC9)", () => {
  test("SC9 two characters fold alike where SQLite's trigram index takes them as one, and otherwise only for Turkish's i", () => {
    const classes = foldClasses();
    const owner = new Map<string, number>();
    const wrong: string[] = [];
    for (const [cp, members] of classes) {
      const mine = foldChar(String.fromCodePoint(cp));
      // Every member of the class folds as this character does.
      for (const member of members) if (foldChar(String.fromCodePoint(member)) !== mine) wrong.push(`${cp.toString(16)} ${member.toString(16)}`);
      // And no character of another class folds so.
      const first = members[0]!;
      const seen = owner.get(mine);
      const turkish = mine === "i" && [0x49, 0x69, 0x130, 0x131].includes(first);
      if (seen !== undefined && seen !== first && !turkish) wrong.push(`${cp.toString(16)} shares ${mine} with ${seen.toString(16)}`);
      owner.set(mine, first);
    }
    expect(wrong.slice(0, 20)).toEqual([]);
  }, 120_000);

  test("SC9 a text is composed, then folded one character to one; I, ı, İ and i are one letter", () => {
    expect(fold("Quarterly REPORT")).toBe("quarterly report");
    expect(fold("Çağrı İstanbul")).toBe("çağri istanbul");
    expect(fold("IŞIK")).toBe(fold("ışık"));
    expect(fold("ışık")).toBe("işik");
    expect(fold("Straße")).toBe("straße");
    expect(fold("ΣΟΦΙΑ ς")).toBe("σοφια σ");
    // composed and decomposed are one
    expect(fold("caf\u00e9")).toBe(fold("cafe\u0301"));
    for (const name of ["a", "Ünïcödé", "x\u{1F600}y"]) expect([...fold(name)].length).toBe([...name].length);
  });
});

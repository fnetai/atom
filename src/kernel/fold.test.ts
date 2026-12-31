// SC9: the kernel's folding is SQLite's full-text index's, character for character, over the
// Basic Multilingual Plane, on the SQLite this Atom runs with (macOS's own, or Bun's on Linux).

import { describe, expect, test } from "bun:test";
import { fold, foldChar, hasAccents, isSeparatorOnly, mapName, mapRange, mapText, nameIndexText, normalizeNameSep, strip } from "./fold";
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

  test("SR1 accents come off Latin, Greek and Cyrillic only; one-way decision per whole q; other scripts and non-combining letters untouched", () => {
    // cafe and café strip alike, while fold keeps the accent on café
    expect(strip("cafe")).toBe("cafe");
    expect(strip("café")).toBe("cafe");
    expect(strip("cafe\u0301")).toBe("cafe");
    expect(fold("café")).toBe("café");
    expect(hasAccents("cafe")).toBe(false);
    expect(hasAccents("café")).toBe(true);

    // Turkish: öğrenci strips to ogrenci; İ/ı fold to i first so hasAccents is false on İ/ı alone
    expect(strip("öğrenci")).toBe("ogrenci");
    expect(strip("Ağaç çizimleri")).toBe("agac cizimleri");
    expect(strip("Işık")).toBe("isik");
    expect(hasAccents("öğrenci")).toBe(true);
    expect(hasAccents("ogrenci")).toBe(false);
    expect(fold("ogrenci")).not.toBe(fold("öğrenci"));
    expect(hasAccents("İSTANBUL")).toBe(false);
    expect(hasAccents("ışık")).toBe(true); // because of ş

    // Cyrillic й -> и, ё -> е; Greek ά -> α, ΐ -> ι; stacked combining marks after Latin
    expect(strip("йод ёлка")).toBe("иод елка");
    expect(hasAccents("йод")).toBe(true);
    expect(strip("Αθήνα ΐ")).toBe("αθηνα ι");
    expect(strip("a\u0308\u0304")).toBe("a");

    // Non-decomposable Latin letters stay as they are
    expect(strip("Straße")).toBe("straße");
    expect(strip("æø")).toBe("æø");
    expect(hasAccents("ß")).toBe(false);
    expect(hasAccents("ø")).toBe(false);
    expect(hasAccents("æ")).toBe(false);

    // Other scripts (Thai, Hebrew with niqqud, Devanagari) keep their combining marks
    expect(strip("กิน")).toBe("กิน");
    expect(hasAccents("กิน")).toBe(false);
    expect(strip("שָׁלוֹם")).toBe("שָׁלוֹם");
    expect(hasAccents("שָׁלוֹם")).toBe(false);
    expect(strip("हिन्दी")).toBe("हिन्दी");
    expect(hasAccents("हिन्दी")).toBe(false);

    // Decision per whole q: any accented letter keeps accents across the whole q
    expect(hasAccents("café ogrenci")).toBe(true);
    expect(fold("café ogrenci")).toBe("café ogrenci");
    expect(fold("café öğrenci")).toBe("café öğrenci");
    expect(fold("café ogrenci")).not.toBe(fold("café öğrenci"));

    // SR6: UTF-16 offset mapping across decomposed accents and emoji surrogate pairs
    const decomposed = "🎉 cafe\u0301 note";
    const mapped = mapText(decomposed, true);
    expect(mapped.text).toBe("🎉 cafe note");
    const at = mapped.text.indexOf("cafe");
    const range = mapRange(mapped, at, at + 4)!;
    expect(decomposed.slice(range[0], range[1])).toBe("cafe\u0301");
  });

  test("SR1: name separator normalization, separator-only preservation, and UTF-16 span mapping", () => {
    expect(isSeparatorOnly("-")).toBe(true);
    expect(isSeparatorOnly("._- ")).toBe(true);
    expect(isSeparatorOnly(".env")).toBe(false);
    expect(isSeparatorOnly("")).toBe(false);

    expect(normalizeNameSep("open-questions.md")).toBe("open questions md");
    expect(normalizeNameSep("open--questions.md")).toBe("open questions md");
    expect(normalizeNameSep(".env")).toBe(" env");
    expect(normalizeNameSep("v1.2.3")).toBe("v1 2 3");

    expect(nameIndexText("open-questions.md")).toBe("open questions md");
    expect(nameIndexText("a---b.md")).toBe("a b md\u001fa---b.md");

    const mapped = mapName("open--questions.md", true);
    expect(mapped.text).toBe("open questions md");
    const r = mapRange(mapped, 0, "open questions".length)!;
    expect("open--questions.md".slice(r[0], r[1])).toBe("open--questions");

    const envMapped = mapName(".env", true);
    expect(envMapped.text).toBe(" env");
    const er = mapRange(envMapped, 1, 4)!;
    expect(".env".slice(er[0], er[1])).toBe("env");
  });
});

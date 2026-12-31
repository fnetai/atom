// SC9: the kernel's folding is SQLite's full-text index's, character for character, over the
// Basic Multilingual Plane, on the SQLite this Atom runs with (macOS's own, or Bun's on Linux).

import { describe, expect, test } from "bun:test";
import {
  fold,
  foldChar,
  FOLDING,
  hasAccents,
  isSeparatorOnly,
  limitCombiningMarks,
  mapName,
  mapRange,
  mapText,
  MAX_COMBINING_MARKS,
  nameIndexText,
  normalizeNameSep,
  strip,
  stripFolded,
} from "./fold";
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

  test("SC9: combining-mark runs are capped at 30 (UAX #15 Stream-Safe), leaving ordinary text identical", () => {
    expect(MAX_COMBINING_MARKS).toBe(30);
    expect(FOLDING).toMatch(/^[0-9a-f]{16}$/);

    // Zero-copy identity on ASCII, Vietnamese, Hebrew with niqqud/cantillation, Thai, Devanagari, and 30-mark runs.
    const unchanged = [
      "Plain ASCII text 0123456789.",
      "Tiếng Việt o\u031b\u0301 a\u0302\u0323 u\u031b\u0309",
      "שָׁלוֹם בְּרֵאשִׁית אֶ\u05adרֶץ",
      "กิน ผู้ใหญ่ น้ำ",
      "हिन्दी संस्कृतम्",
      "e" + "\u0301".repeat(30),
      "ש" + "\u0301\u0323".repeat(15),
    ];
    for (const s of unchanged) {
      expect(limitCombiningMarks(s)).toBe(s);
    }

    // Runs over 30 marks (BMP and astral combining marks) are capped to 30.
    expect([...limitCombiningMarks("e" + "\u0301".repeat(31))].length).toBe(31);
    expect(limitCombiningMarks("e" + "\u0301".repeat(31))).toBe("e" + "\u0301".repeat(30));
    expect([...limitCombiningMarks("a" + "\u{E0100}".repeat(40))].length).toBe(31);

    // Consistency and idempotence across Latin, Hebrew, Thai, Hangul Jamo, leading marks, Me+Mn, and alternating marks.
    const overLimit = [
      "a" + "\u0301".repeat(50),
      "a" + "\u0301\u0323".repeat(40),
      "\u05e9" + "\u0301\u0323".repeat(40),
      "ก" + "\u0e31\u0e49".repeat(30),
      "\u1100\u1161" + "\u0301\u0323".repeat(35),
      "\u0301\u0323".repeat(40) + "end",
      "x\u20dd" + "\u0301".repeat(45) + "y",
      // NFC-expanding combining marks (1 \p{M} -> 2 \p{M} under NFC) capped both before and after NFC.
      "a" + "\u0344".repeat(16) + "\u20dd",
      "a" + "\u0344".repeat(16) + "\u09be",
      "a" + "\u0344".repeat(30),
      "x" + "\u0f73".repeat(30),
      "y" + "\ufb2c".repeat(20),
      "z" + "\u{1d160}".repeat(20),
    ];
    for (const s of overLimit) {
      const f = fold(s);
      const st = strip(s);
      expect(stripFolded(f)).toBe(st);
      expect(fold(f)).toBe(f);
      expect(strip(st)).toBe(st);
      expect(mapText(s, false).text).toBe(f);
      expect(mapText(s, true).text).toBe(st);
    }

    // UTF-16 offset mapping stays exact around and across a capped combining-mark run (including emoji surrogate pairs).
    const longMarkRun = "e" + "\u0301\u0323".repeat(40);
    const src = `🎉 cafe ${longMarkRun} note`;
    for (const stripped of [false, true]) {
      const mapped = mapText(src, stripped);
      for (const word of ["cafe", "note"]) {
        const at = mapped.text.indexOf(word);
        expect(at).toBeGreaterThanOrEqual(0);
        const r = mapRange(mapped, at, at + word.length)!;
        expect(src.slice(r[0], r[1])).toBe(word);
      }
      const clusterAt = mapped.text.indexOf("cafe") + 5;
      const clusterEnd = mapped.text.indexOf(" note");
      const cr = mapRange(mapped, clusterAt, clusterEnd)!;
      expect(src.slice(cr[0], cr[1])).toBe(longMarkRun);
    }
  });

  test("SC9: folding and accent stripping take bounded time on 1 MiB of combining marks", () => {
    const samples = [
      "a" + "\u0301\u0323".repeat(262_144),
      "\u05e9" + "\u0301\u0323".repeat(262_144),
      "\u0301\u0323".repeat(262_144),
    ];
    for (const s of samples) {
      const t0 = performance.now();
      const f = fold(s);
      const st = strip(s);
      const sf = stripFolded(s);
      const mf = mapText(s, false);
      const mt = mapText(s, true);
      const elapsed = performance.now() - t0;
      expect(mf.text).toBe(f);
      expect(mt.text).toBe(st);
      expect(sf.length).toBeLessThanOrEqual(32);
      expect(elapsed).toBeLessThan(1_500);
    }
  });
});

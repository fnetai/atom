// GR8 (Format 20): unit tests for pure tag normalization, extraction, spelling selection, and subtype resolution.

import { describe, expect, test } from "bun:test";
import {
  extractFrontmatterTags,
  extractFrontmatterTagsFromDocJson,
  markdownTypesFromTypeRows,
  normalizeTag,
  normalizeTagQuery,
  pickWinningTagDisplay,
  sameParsedTags,
  TAG_KEY_MAX_BYTES,
  TAGS_MAX_PER_ATOM,
} from "./tags";

describe("GR8: tag normalization and extraction", () => {
  test("folds case including Turkish I/ı/İ/i, trims whitespace, and preserves display spelling", () => {
    expect(normalizeTag("  Heating  ")).toEqual({ tag_key: "heating", display: "Heating" });
    expect(normalizeTag("İstanbul")).toEqual({ tag_key: "istanbul", display: "İstanbul" });
    expect(normalizeTag("ısparta")).toEqual({ tag_key: "isparta", display: "ısparta" });
    expect(normalizeTag("IZMIR")).toEqual({ tag_key: "izmir", display: "IZMIR" });
  });

  test("drops a single leading # and rejects bare # or whitespace", () => {
    expect(normalizeTag("#focus")).toEqual({ tag_key: "focus", display: "focus" });
    expect(normalizeTag("  # Home ")).toEqual({ tag_key: "home", display: "Home" });
    expect(normalizeTag("##double")).toEqual({ tag_key: "#double", display: "#double" });
    expect(normalizeTag("#")).toBeNull();
    expect(normalizeTag("  #  ")).toBeNull();
    expect(normalizeTag("")).toBeNull();
    expect(normalizeTag("   ")).toBeNull();
    expect(normalizeTagQuery("#Heating")).toBe("heating");
  });

  test("keeps hierarchical-looking a/b as a single tag", () => {
    expect(normalizeTag("home/heating")).toEqual({ tag_key: "home/heating", display: "home/heating" });
    expect(normalizeTag("#Work/Q3/Plans")).toEqual({ tag_key: "work/q3/plans", display: "Work/Q3/Plans" });
  });

  test("NFC-normalizes decomposed characters and bounds combining marks", () => {
    const nfd = "cafe\u0301";
    const parsed = normalizeTag(nfd);
    expect(parsed).toEqual({ tag_key: "café", display: "café" });
    const manyMarks = "a" + "\u0301".repeat(20);
    const limited = normalizeTag(manyMarks);
    expect(limited).not.toBeNull();
    expect(limited!.display.length).toBeLessThan(manyMarks.length);
  });

  test("rejects control chars, newlines, BiDi marks, BOM, Unicode Tag chars, and unpaired surrogates", () => {
    const bad = [
      "a\u0000b",
      "a\nb",
      "a\rb",
      "a\tb",
      "a\u007fb",
      "a\u0085b",
      "a\u061cb",
      "a\u200eb",
      "a\u200fb",
      "a\u200bb",
      "a\u200cb",
      "a\u200db",
      "a\u2060b",
      "a\u2028b",
      "a\u2029b",
      "a\u202eb",
      "a\u2066b",
      "\ufefffocus",
      "focus\u{E0041}",
      "bad\uD800",
    ];
    for (const s of bad) {
      expect(normalizeTag(s)).toBeNull();
    }
    expect(normalizeTag(123)).toBeNull();
    expect(normalizeTag(null)).toBeNull();
  });

  test("enforces 64-byte UTF-8 boundary for both ASCII and multibyte tags", () => {
    const exactAscii = "a".repeat(TAG_KEY_MAX_BYTES);
    expect(normalizeTag(exactAscii)?.tag_key.length).toBe(64);
    expect(normalizeTag("a".repeat(TAG_KEY_MAX_BYTES + 1))).toBeNull();

    // 'é' is 2 UTF-8 bytes
    expect(normalizeTag("é".repeat(32))).not.toBeNull();
    expect(normalizeTag("é".repeat(33))).toBeNull();
    // 'ş' is 2 UTF-8 bytes; 'İ' is 2 bytes
    expect(normalizeTag("İ".repeat(32))).toEqual({ tag_key: "i".repeat(32), display: "İ".repeat(32) });
    // '中' is 3 UTF-8 bytes: 21 * 3 = 63 ok, 22 * 3 = 66 rejected
    expect(normalizeTag("中".repeat(21))).not.toBeNull();
    expect(normalizeTag("中".repeat(22))).toBeNull();
  });

  test("extracts array or single string tags, deduplicates (first wins), skips non-strings, and caps at 32", () => {
    expect(extractFrontmatterTags({ fields: { tags: ["#Heating", "heating", 42, null, "Water", "  ", { x: 1 }] } })).toEqual([
      { tag_key: "heating", display: "Heating" },
      { tag_key: "water", display: "Water" },
    ]);
    expect(extractFrontmatterTags({ fields: { tags: "#Solo" } })).toEqual([{ tag_key: "solo", display: "Solo" }]);
    expect(extractFrontmatterTags({ fields: { tags: "heating, living room, #boiler, , HEATING" } })).toEqual([
      { tag_key: "heating", display: "heating" },
      { tag_key: "living room", display: "living room" },
      { tag_key: "boiler", display: "boiler" },
    ]);
    // Array elements are NOT split on commas.
    expect(extractFrontmatterTags({ fields: { tags: ["a, b"] } })).toEqual([
      { tag_key: "a, b", display: "a, b" },
    ]);
    expect(extractFrontmatterTags({ fields: { title: "No tags" } })).toEqual([]);
    expect(extractFrontmatterTags({ fields: null })).toEqual([]);
    expect(extractFrontmatterTags({ fields: [] })).toEqual([]);
    expect(extractFrontmatterTags(null)).toEqual([]);

    const many = Array.from({ length: 50 }, (_, i) => `tag-${i}`);
    const extracted = extractFrontmatterTags({ fields: { tags: many } });
    expect(extracted).toHaveLength(TAGS_MAX_PER_ATOM);
    expect(extracted[0]).toEqual({ tag_key: "tag-0", display: "tag-0" });
    expect(extracted[31]).toEqual({ tag_key: "tag-31", display: "tag-31" });
  });

  test("extractFrontmatterTagsFromDocJson handles fast-path, valid JSON, and malformed JSON", () => {
    expect(extractFrontmatterTagsFromDocJson('{"name":"a.md","text":"hello"}')).toEqual([]);
    expect(extractFrontmatterTagsFromDocJson('{"fields":{"tags":["Alpha","#beta"]}}')).toEqual([
      { tag_key: "alpha", display: "Alpha" },
      { tag_key: "beta", display: "beta" },
    ]);
    expect(extractFrontmatterTagsFromDocJson('{"tags": broken')).toEqual([]);
  });

  test("sameParsedTags compares tag_key -> display mappings regardless of order", () => {
    expect(sameParsedTags([], [])).toBe(true);
    expect(
      sameParsedTags(
        [
          { tag_key: "a", display: "A" },
          { tag_key: "b", display: "b" },
        ],
        [
          { tag_key: "b", display: "b" },
          { tag_key: "a", display: "A" },
        ],
      ),
    ).toBe(true);
    expect(sameParsedTags([{ tag_key: "a", display: "A" }], [{ tag_key: "a", display: "a" }])).toBe(false);
    expect(sameParsedTags([{ tag_key: "a", display: "A" }], [])).toBe(false);
  });

  test("pickWinningTagDisplay chooses highest count and breaks ties by code points", () => {
    expect(pickWinningTagDisplay(new Map(), "fallback")).toBe("fallback");
    expect(
      pickWinningTagDisplay(
        new Map([
          ["heating", 2],
          ["Heating", 3],
          ["HEATING", 1],
        ]),
        "fallback",
      ),
    ).toBe("Heating");
    // Tie: 'H' (0x48) < 'h' (0x68)
    expect(
      pickWinningTagDisplay(
        new Map([
          ["heating", 2],
          ["Heating", 2],
        ]),
        "fallback",
      ),
    ).toBe("Heating");
  });

  test("markdownTypesFromTypeRows resolves extends chains and stops on cycles", () => {
    const types = markdownTypesFromTypeRows([
      { name: "note", doc: JSON.stringify({ extends: "atom.file.markdown" }) },
      { name: "daily.note", doc: JSON.stringify({ extends: "note" }) },
      { name: "plain", doc: JSON.stringify({ extends: "atom.file.text" }) },
      { name: "cycleA", doc: JSON.stringify({ extends: "cycleB" }) },
      { name: "cycleB", doc: JSON.stringify({ extends: "cycleA" }) },
      { name: "broken", doc: "{not-json" },
    ]);
    expect(types.has("atom.file.markdown")).toBe(true);
    expect(types.has("note")).toBe(true);
    expect(types.has("daily.note")).toBe(true);
    expect(types.has("plain")).toBe(false);
    expect(types.has("cycleA")).toBe(false);
    expect(types.has("broken")).toBe(false);
  });
});

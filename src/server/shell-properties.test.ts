// Pure unit tests for `apps/editor/properties.ts` (shared between `@avioos/editor` and Info).

import { describe, expect, test } from "bun:test";
import { formatBytes } from "../shell/bytes";
import { saidDate, saidWhenFully } from "../shell/when-fully";
import {
  classifyPropertyValue,
  extractFrontmatterBlock,
  extractProperties,
  extractTagChipItems,
  formatParsedNested,
  formatPropertyDate,
  formatPropertyDateTime,
  isQueriesListEntry,
  parsePropertyLink,
  plainList,
  plainPropertyLines,
  plainPropertyMultiline,
  plainPropertyText,
  plainValue,
  shownValue,
  tagChipValue,
  webPropertyDisplayText,
  webPropertyHref,
} from "../../apps/editor/properties";

const fixedOpts = {
  locale: "en-GB",
  now: new Date("2026-12-27T10:00:00Z"),
  formatDate: (iso: string) => `DATE(${iso})`,
  formatDateTime: (iso: string) => `TIME(${iso})`,
};

describe("properties module: raw block extraction, ordering, and spelling", () => {
  test("extractFrontmatterBlock handles LF, CRLF, BOM, ... close, and missing/unclosed blocks", () => {
    expect(extractFrontmatterBlock("# No frontmatter")).toBeNull();
    expect(extractFrontmatterBlock("---\nunclosed: true\n")).toBeNull();
    expect(extractFrontmatterBlock("---\ntitle: Hello\n---\nBody")).toBe("title: Hello\n");
    expect(extractFrontmatterBlock("\uFEFF---\r\ntitle: Hello\r\n...\r\nBody")).toBe("title: Hello\n");
    expect(extractFrontmatterBlock("---\n---\nBody")).toBe("");
    expect(extractFrontmatterBlock("---\r\n---\r\nBody")).toBe("");
  });

  test("preserves raw single-line numeric spellings and line order including numeric keys from Bun.YAML.parse", () => {
    const body = [
      "version: 1.10 # trailing comment",
      "zip: 007",
      '"2024": year-quoted',
      "1.10: float-key",
      "007: zero-key",
      "alpha: first",
      "neg: -0",
      "sci: 1.2e3",
    ].join("\n");
    const raw = `---\n${body}\n---\nBody`;
    const fields = Bun.YAML.parse(body) as Record<string, unknown>;
    const entries = extractProperties(raw, fields, fixedOpts);
    expect(entries.map(e => e.label)).toEqual(["version", "zip", "2024", "1.10", "007", "alpha", "neg", "sci"]);
    expect(entries.find(e => e.label === "version")?.value).toEqual({ kind: "number", text: "1.10" });
    expect(entries.find(e => e.label === "zip")?.value).toEqual({ kind: "number", text: "007" });
    expect(entries.find(e => e.label === "1.10")?.value).toEqual({ kind: "text", text: "float-key" });
    expect(entries.find(e => e.label === "007")?.value).toEqual({ kind: "text", text: "zero-key" });
    expect(entries.find(e => e.label === "neg")?.value).toEqual({ kind: "number", text: "-0" });
    expect(entries.find(e => e.label === "sci")?.value).toEqual({ kind: "number", text: "1.2e3" });
  });

  test("preserves numeric spellings in flow lists and block lists (indented and column-0)", () => {
    const body = [
      "flow: [1.10, 007, \"1.10\", true]",
      "indented:",
      "  - 1.10 # keep",
      "  - 007",
      "col0:",
      "- 2.50",
      "- 009",
    ].join("\n");
    const raw = `---\n${body}\n---\nBody`;
    const fields = Bun.YAML.parse(body) as Record<string, unknown>;
    const entries = extractProperties(raw, fields, fixedOpts);
    expect(entries.find(e => e.key === "flow")?.value).toEqual({
      kind: "list",
      items: [
        { kind: "number", text: "1.10" },
        { kind: "number", text: "007" },
        { kind: "text", text: "1.10" },
        { kind: "tick", checked: true, text: "Yes" },
      ],
    });
    expect(entries.find(e => e.key === "indented")?.value).toEqual({
      kind: "list",
      items: [
        { kind: "number", text: "1.10" },
        { kind: "number", text: "007" },
      ],
    });
    expect(entries.find(e => e.key === "col0")?.value).toEqual({
      kind: "list",
      items: [
        { kind: "number", text: "2.50" },
        { kind: "number", text: "009" },
      ],
    });
  });

  test("nested values always render server-parsed JSON (never spoofed by escaped or explicit duplicate keys)", () => {
    const rawEscaped = [
      "---",
      "b: {approved: false}",
      '"\\x62": {approved: true}',
      "---",
      "Body",
    ].join("\n");
    const fieldsEscaped = { b: { approved: true } };
    const entriesEscaped = extractProperties(rawEscaped, fieldsEscaped, fixedOpts);
    expect(entriesEscaped.find(e => e.key === "b")?.value).toEqual({
      kind: "nested",
      text: "approved: true",
    });

    const rawExplicit = [
      "---",
      "b: {approved: false}",
      "? b",
      ": {approved: true}",
      "---",
      "Body",
    ].join("\n");
    const fieldsExplicit = { b: { approved: true } };
    const entriesExplicit = extractProperties(rawExplicit, fieldsExplicit, fixedOpts);
    expect(entriesExplicit.find(e => e.key === "b")?.value).toEqual({
      kind: "nested",
      text: "approved: true",
    });

    // Scalar overwritten via escaped duplicate key also drops the earlier raw spelling.
    const rawScalarDup = ["---", "n: 1.10", '"\\x6e": 2.20', "---"].join("\n");
    expect(extractProperties(rawScalarDup, { n: 2.2 }, fixedOpts).find(e => e.key === "n")?.value).toEqual({
      kind: "number",
      text: "2.2",
    });

    // Scalar overwritten via explicit `? key` drops the earlier raw spelling.
    const rawScalarExplicit = ["---", "n: 1.10", "? n", ": 2.20", "---"].join("\n");
    expect(extractProperties(rawScalarExplicit, { n: 2.2 }, fixedOpts).find(e => e.key === "n")?.value).toEqual({
      kind: "number",
      text: "2.2",
    });
    // Repeated numeric keys (including nested values) drop raw spelling and use canonical key label.
    const rawNumDup = ["---", "0x10: a", "16: b", "---"].join("\n");
    const numDupEntries = extractProperties(rawNumDup, { "16": "b" }, fixedOpts);
    expect(numDupEntries.map(e => [e.label, e.value])).toEqual([["16", { kind: "text", text: "b" }]]);

    const rawNestedDup = ["---", "1.10: {approved: false}", '"1.1": {approved: true}', "---"].join("\n");
    const nestedDupEntries = extractProperties(rawNestedDup, { "1.1": { approved: true } }, fixedOpts);
    expect(nestedDupEntries.map(e => [e.label, e.value])).toEqual([
      ["1.1", { kind: "nested", text: "approved: true" }],
    ]);

    // Unsafe integer whose written digits lost precision shows the stored rounded number.
    const rawUnsafe = ["---", "n: 9007199254740993", "list: [9007199254740993]", "---"].join("\n");
    const unsafeEntries = extractProperties(rawUnsafe, { n: 9007199254740992, list: [9007199254740992] }, fixedOpts);
    expect(unsafeEntries.find(e => e.key === "n")?.value).toEqual({ kind: "number", text: "9007199254740992" });
    expect(unsafeEntries.find(e => e.key === "list")?.value).toEqual({
      kind: "list",
      items: [{ kind: "number", text: "9007199254740992" }],
    });
  });

  test("handles quoted keys, comments, CRLF, BOM, and multiline scalar text without ␊", () => {
    const raw = [
      "\uFEFF---",
      "# leading comment",
      '"key: with colon": plain value',
      "'single''quoted': ok",
      "dup: 1.10",
      "dup: 2.20",
      'quoted_num: "1.10"',
      "multi: |",
      "  line 1",
      "  line 2",
      "nested:",
      "  child: 1",
      "  # comment belonging to next key",
      "next: 3",
      "flow: [a, b]",
      "---",
      "Body",
    ].join("\r\n");
    const fields: Record<string, unknown> = {
      "key: with colon": "plain value",
      "single'quoted": "ok",
      dup: 2.2,
      quoted_num: "1.10",
      multi: "line 1\nline 2",
      nested: { child: 1 },
      next: 3,
      flow: ["a", "b"],
    };
    const entries = extractProperties(raw, fields, fixedOpts);
    expect(entries.map(e => e.key)).toEqual(["key: with colon", "single'quoted", "dup", "quoted_num", "multi", "nested", "next", "flow"]);
    expect(entries.find(e => e.key === "dup")?.value).toEqual({ kind: "number", text: "2.2" });
    expect(entries.find(e => e.key === "quoted_num")?.value).toEqual({ kind: "text", text: "1.10" });
    // Multiline scalar keeps real newlines (no ␊ for a line break).
    expect(entries.find(e => e.key === "multi")?.value).toEqual({ kind: "text", text: "line 1\nline 2" });
    // Nested mapping uses server-parsed indented lines and never leaks comments from subsequent keys.
    expect(entries.find(e => e.key === "nested")?.value).toEqual({
      kind: "nested",
      text: "child: 1",
    });
    expect(entries.find(e => e.key === "flow")?.value).toEqual({
      kind: "list",
      items: [
        { kind: "text", text: "a" },
        { kind: "text", text: "b" },
      ],
    });
  });

  test("falls back to parsed values when raw spelling is anchor/tag/absent or fields carry extra keys", () => {
    const raw = "---\na: !custom 42\nb: &ref 1\n---\n";
    const entries = extractProperties(raw, { a: 42, b: 1, extra: "yes" }, fixedOpts);
    expect(entries.map(e => e.key)).toEqual(["a", "b", "extra"]);
    expect(entries[0]?.value).toEqual({ kind: "number", text: "42" });
    expect(entries[1]?.value).toEqual({ kind: "number", text: "1" });
    expect(entries[2]?.value).toEqual({ kind: "text", text: "yes" });
  });

  test("returns empty for missing/non-object fields and skips prototype keys", () => {
    expect(extractProperties("---\na: 1\n---\n", null)).toEqual([]);
    expect(extractProperties("---\na: 1\n---\n", undefined)).toEqual([]);
    const obj = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":"ok"}') as Record<string, unknown>;
    const entries = extractProperties("---\n__proto__: x\nsafe: ok\n---\n", obj, fixedOpts);
    expect(entries.map(e => e.key)).toEqual(["safe"]);
  });
});

describe("properties module: classification, links, escaping, dates, and scale", () => {
  test("classifies none, tick, number, date, time, link, text, list, and nested values", () => {
    expect(classifyPropertyValue(null, undefined, fixedOpts)).toEqual({ kind: "none", text: "—" });
    expect(classifyPropertyValue("", undefined, fixedOpts)).toEqual({ kind: "none", text: "—" });
    expect(classifyPropertyValue([], undefined, fixedOpts)).toEqual({ kind: "none", text: "—" });
    expect(classifyPropertyValue(true, undefined, fixedOpts)).toEqual({ kind: "tick", checked: true, text: "Yes" });
    expect(classifyPropertyValue(false, undefined, fixedOpts)).toEqual({ kind: "tick", checked: false, text: "No" });
    expect(classifyPropertyValue("2027-03-02", undefined, fixedOpts)).toEqual({ kind: "date", text: "DATE(2027-03-02)" });
    expect(classifyPropertyValue("2024-02-29", undefined, fixedOpts)).toEqual({ kind: "date", text: "DATE(2024-02-29)" });
    expect(classifyPropertyValue("2027-03-02T14:30:00Z", undefined, fixedOpts)).toEqual({ kind: "time", text: "TIME(2027-03-02T14:30:00Z)" });
    expect(classifyPropertyValue("2024-02-29T12:00:00Z", undefined, fixedOpts)).toEqual({ kind: "time", text: "TIME(2024-02-29T12:00:00Z)" });
    // Non-existent calendar days stay plain text in classifyPropertyValue, plainValue, and shownValue lists.
    for (const badDate of [
      "2024-02-30",
      "2024-04-31",
      "2023-02-29",
      "2024-02-30T10:00:00Z",
      "2024-04-31T08:15Z",
      "2023-02-29T12:00:00+02:00",
    ]) {
      expect(classifyPropertyValue(badDate, undefined, fixedOpts)).toEqual({ kind: "text", text: badDate });
      expect(plainValue(badDate, fixedOpts)).toBe(badDate);
      expect(shownValue([badDate], fixedOpts)).toBe(badDate);
    }
    expect(classifyPropertyValue("https://example.test/path", undefined, fixedOpts)).toEqual({
      kind: "link",
      href: "https://example.test/path",
      text: "https://example.test/path",
    });
    expect(classifyPropertyValue("http://example.test", undefined, fixedOpts).kind).toBe("link");
    expect(classifyPropertyValue("mailto:a@example.test", undefined, fixedOpts).kind).toBe("link");
    expect(classifyPropertyValue([{ a: 1 }], undefined, fixedOpts).kind).toBe("nested");
    expect(classifyPropertyValue({ a: 1 }, undefined, fixedOpts)).toEqual({ kind: "nested", text: "a: 1" });
    expect(classifyPropertyValue({}, undefined, fixedOpts)).toEqual({ kind: "none", text: "—" });
    expect(classifyPropertyValue(JSON.parse('{"__proto__":1}'), undefined, fixedOpts)).toEqual({ kind: "none", text: "—" });
  });

  test("webPropertyHref and webPropertyDisplayText block relative, credentialed, backslash, and homograph link spoofs", () => {
    const bases = ["https://atom.example/atoms/a1", "http://localhost:4280/atoms/a1"];
    for (const base of bases) {
      const origin = new URL(base).origin;
      for (const good of ["https://example.test/docs", "http://example.test/docs"]) {
        const href = webPropertyHref(good);
        expect(href).toBe(good);
        expect(new URL(href!, base).href).toBe(href!);
        expect(new URL(href!, base).origin).not.toBe(origin);
        expect(webPropertyDisplayText(good, href!, good)).toBe(good);
      }
      // Case-only difference in host keeps written text while href is canonical lowercase host.
      const mixed = "https://Example.COM/Path";
      const mixedHref = webPropertyHref(mixed);
      expect(mixedHref).toBe("https://example.com/Path");
      expect(new URL(mixedHref!, base).href).toBe(mixedHref!);
      expect(webPropertyDisplayText(mixed, mixedHref!, mixed)).toBe(mixed);

      // Disallowed: non-http(s), scheme-relative, relative-looking, userinfo, backslash, empty host, oversized userinfo.
      for (const bad of [
        "mailto:team@example.test",
        "javascript:alert(1)",
        "#section",
        "https:/api/v1/me",
        "https:api/v1/me",
        "https://bank.example@evil.test/",
        "https://evil.test\\@bank.example/",
        `https://bank.example:${"a".repeat(120)}@evil.test/`,
        "https://@evil.test/",
      ]) {
        expect(webPropertyHref(bad)).toBeNull();
      }

      // Hostname cap: 60 characters allowed, 61 characters rejected (null).
      const host60 = `${"a".repeat(56)}.com`;
      const host61 = `${"a".repeat(57)}.com`;
      expect(host60.length).toBe(60);
      expect(host61.length).toBe(61);
      expect(webPropertyHref(`https://${host60}/path`)).toBe(`https://${host60}/path`);
      expect(webPropertyHref(`https://${host61}/path`)).toBeNull();

      // Homograph / look-alike hosts display the canonical punycode URL.
      const cyrillic = "https://\u0430pple.com/";
      const cyrillicHref = webPropertyHref(cyrillic);
      expect(cyrillicHref).toBe("https://xn--pple-43d.com/");
      expect(new URL(cyrillicHref!, base).href).toBe(cyrillicHref!);
      expect(webPropertyDisplayText(cyrillic, cyrillicHref!, cyrillic)).toBe(cyrillicHref!);

      for (const slashChar of ["\u2215", "\u2044"]) {
        const lookalike = `https://bank.example${slashChar}login.evil.test/`;
        const lookalikeHref = webPropertyHref(lookalike);
        expect(lookalikeHref).not.toBeNull();
        expect(new URL(lookalikeHref!, base).href).toBe(lookalikeHref!);
        expect(new URL(lookalikeHref!, base).origin).not.toBe(origin);
        expect(webPropertyDisplayText(lookalike, lookalikeHref!, lookalike)).toBe(lookalikeHref!);
      }
    }
  });

  test("strictly restricts property links and keeps #section and javascript: as plain text", () => {
    expect(parsePropertyLink("#section")).toBeNull();
    expect(parsePropertyLink("javascript:alert(1)")).toBeNull();
    expect(parsePropertyLink("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(parsePropertyLink("https://example.test with space")).toBeNull();
    expect(parsePropertyLink("//evil.example/phish")).toBeNull();
    expect(parsePropertyLink("http://")).toBeNull();
    expect(classifyPropertyValue("#section", undefined, fixedOpts).kind).toBe("text");
    expect(classifyPropertyValue("javascript:alert(1)", undefined, fixedOpts).kind).toBe("text");
    expect(classifyPropertyValue("<img src=x onerror=alert(1)>", undefined, fixedOpts)).toEqual({
      kind: "text",
      text: "<img src=x onerror=alert(1)>",
    });
  });

  test("escapes controls, invisibles, and stray joiners while preserving Persian, emoji ZWJ, and emoji VS16", () => {
    // Classic controls, BiDi override, zero-width, Unicode tag.
    expect(plainPropertyText("a\u0007b\u202ec\u200bd\u2060e\u{E0041}f")).toBe(
      "a␇b\u2039U+202E\u203ac\u2039U+200B\u203ad\u2039U+2060\u203ae\u2039U+E0041\u203af",
    );
    // Additional invisible characters.
    for (const cp of [
      0x00ad, 0x034f, 0x115f, 0x1160, 0x180e, 0x2028, 0x2029,
      0x2061, 0x2062, 0x2063, 0x2064, 0x3164, 0xffa0, 0xfe00, 0xfe0e, 0xe0100,
    ]) {
      const ch = String.fromCodePoint(cp);
      const expected = `\u2039U+${cp.toString(16).toUpperCase().padStart(4, "0")}\u203a`;
      expect(plainPropertyText(`x${ch}y`)).toBe(`x${expected}y`);
    }
    // Stray U+200C, U+200D, U+FE0F, and joiners between Latin letters are escaped (preventing disguises like appro\u200dved).
    expect(plainPropertyText("a\u200d!")).toBe("a\u2039U+200D\u203a!");
    expect(plainPropertyText("a\u200c ")).toBe("a\u2039U+200C\u203a ");
    expect(plainPropertyText("appro\u200dved")).toBe("appro\u2039U+200D\u203aved");
    expect(plainPropertyText("a\ufe0fb")).toBe("a\u2039U+FE0F\u203ab");
    // Braille blank U+2800 and interlinear annotations U+FFF9-FFFB are escaped.
    for (const cp of [0x2800, 0xfff9, 0xfffa, 0xfffb]) {
      const ch = String.fromCodePoint(cp);
      expect(plainPropertyText(`x${ch}y`)).toBe(`x\u2039U+${cp.toString(16).toUpperCase().padStart(4, "0")}\u203ay`);
    }
    // Legitimate Persian ZWNJ, Hindi ZWJ, family emoji ZWJ, keycap emoji, and emoji VS16 stay intact.
    expect(plainPropertyText("می‌خواهم")).toBe("می\u200cخواهم");
    expect(plainPropertyText("क्‍ष")).toBe("क्\u200dष");
    expect(plainPropertyText("👨‍👩‍👧‍👦")).toBe("👨‍👩‍👧‍👦");
    expect(plainPropertyText("❤️‍🔥")).toBe("❤️‍🔥");
    expect(plainPropertyText("❤️")).toBe("❤️");
    expect(plainPropertyText("1️⃣")).toBe("1️⃣");

    // plainPropertyLines keeps LF only; plainPropertyMultiline keeps LF and TAB.
    expect(plainPropertyLines("one\ntwo\r\t\u0007")).toBe("one\ntwo␍␉␇");
    expect(plainPropertyMultiline("line1\n\tindented\u202e\u0007")).toBe("line1\n\tindented\u2039U+202E\u203a␇");

    // Blank and invisible-only property names show quiet "(no name)".
    const fields: Record<string, unknown> = { "": 1, "   ": 2, "\u3164": 3, "\u00ad": 4, real: 5 };
    const entries = extractProperties(null, fields, fixedOpts);
    expect(entries.map(e => [e.label, e.labelQuiet ?? false])).toEqual([
      ["(no name)", true],
      ["(no name)", true],
      ["(no name)", true],
      ["(no name)", true],
      ["real", false],
    ]);
  });

  test("formatPropertyDate and formatPropertyDateTime match saidDate and saidWhenFully identically", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      for (const lang of ["en-GB", "en-US"]) {
        Object.defineProperty(globalThis, "navigator", { value: { language: lang }, configurable: true });
        const now = new Date("2026-12-27T10:00:00Z");
        for (const d of ["2024-02-29", "2026-06-15", "2027-03-02"]) {
          expect(formatPropertyDate(d, lang)).toBe(saidDate(d));
        }
        for (const ts of [
          "2026-12-27T08:15:00Z", // today
          "2026-12-26T22:00:00Z", // yesterday
          "2026-12-23T14:30:00Z", // within 6 days
          "2026-06-10T23:20:00Z", // older date
          "2027-01-05T09:00:00Z", // future
        ]) {
          expect(formatPropertyDateTime(ts, lang, now)).toBe(saidWhenFully(ts, now));
        }
      }
    } finally {
      if (saved) Object.defineProperty(globalThis, "navigator", saved);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  test("handles 256 properties, 60k-char value, 5k chips, deep nesting, and 990 date-times fast", () => {
    const rawLines = ["---"];
    const fields: Record<string, unknown> = {};
    for (let i = 0; i < 256; i++) {
      rawLines.push(`p${i}: value-${i}`);
      fields[`p${i}`] = `value-${i}`;
    }
    rawLines.push("---", "");
    const t0 = performance.now();
    const entries = extractProperties(rawLines.join("\n"), fields, fixedOpts);
    expect(entries.length).toBe(256);
    expect(performance.now() - t0).toBeLessThan(50);

    const longVal = "x".repeat(60_000);
    expect(classifyPropertyValue(longVal, undefined, fixedOpts)).toEqual({ kind: "text", text: longVal });

    const manyChips = Array.from({ length: 5_000 }, (_, i) => `t${i}`);
    const listVal = classifyPropertyValue(manyChips, undefined, fixedOpts);
    expect(listVal.kind).toBe("list");
    if (listVal.kind === "list") expect(listVal.items.length).toBe(5_000);

    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 16; i++) deep = { level: deep };
    expect(classifyPropertyValue(deep, undefined, fixedOpts).kind).toBe("nested");

    // Cached Intl formatters format 990 date-times well under 100 ms.
    const now = new Date("2026-12-27T10:00:00Z");
    const tDates = performance.now();
    for (let i = 0; i < 990; i++) {
      formatPropertyDateTime("2026-12-20T12:34:00Z", "en-GB", now);
    }
    expect(performance.now() - tDates).toBeLessThan(100);
  });

  test("shared plainList, plainValue, and shownValue helpers match Info wording", () => {
    expect(plainList(["a", 1, true, null])).toBe(true);
    expect(plainList([{ a: 1 }])).toBe(false);
    expect(plainValue(null, fixedOpts)).toBe("—");
    expect(plainValue(true, fixedOpts)).toBe("Yes");
    expect(plainValue(false, fixedOpts)).toBe("No");
    expect(shownValue(["süt", "ekmek"], fixedOpts)).toBe("süt, ekmek");
    expect(shownValue([{ a: 1 }], fixedOpts)).toBe("1 item");
    expect(shownValue([{ a: 1 }, { b: 2 }], fixedOpts)).toBe("2 items");
    expect(shownValue({ a: 1 }, fixedOpts)).toBe("1 field");
    expect(shownValue({ a: 1, b: 2 }, fixedOpts)).toBe("2 fields");
  });

  test("formatParsedNested renders readable YAML-like lines and quotes ambiguous values and keys", () => {
    expect(
      formatParsedNested({
        name: "Oak and Son",
        nested: { level: 2, active: true },
        items: [
          { label: "Alpha", count: 1 },
          { label: "Beta", count: -0 },
        ],
        emptyMap: {},
        emptyList: [],
        numLike: "123",
        floatLike: "1.5",
        negZeroLike: "-0",
        hexLike: "0x10",
        boolLike: "true",
        yesLike: "yes",
        offLike: "off",
        nullLike: "null",
        tildeLike: "~",
        colonSpace: "a: b",
        hashComment: "hello # note",
        "line\nbreak": "ok",
      }),
    ).toBe(
      [
        "name: Oak and Son",
        "nested:",
        "  level: 2",
        "  active: true",
        "items:",
        "  - label: Alpha",
        "    count: 1",
        "  - label: Beta",
        "    count: 0",
        "emptyMap: {}",
        "emptyList: []",
        'numLike: "123"',
        'floatLike: "1.5"',
        'negZeroLike: "-0"',
        'hexLike: "0x10"',
        'boolLike: "true"',
        'yesLike: "yes"',
        'offLike: "off"',
        'nullLike: "null"',
        'tildeLike: "~"',
        'colonSpace: "a: b"',
        'hashComment: "hello # note"',
        '"line\\nbreak": ok',
      ].join("\n"),
    );

    // Hidden marks are escaped via plainPropertyMultiline when rendered through classifyPropertyValue.
    expect(classifyPropertyValue({ note: "a\u200bb\u202ec" })).toEqual({
      kind: "nested",
      text: "note: a\u2039U+200B\u203ab\u2039U+202E\u203ac",
    });

    // Ambiguous strings, real null/false, nested lists, and full Bun.YAML.parse round-trip.
    const roundTripSample = {
      empty: "",
      spaced: "  hi  ",
      dash: "- item",
      bracket: "[1, 2]",
      brace: "{a: 1}",
      hash: "# comment",
      dquote: '"quoted"',
      squote: "'single'",
      realNull: null,
      realFalse: false,
      strNull: "null",
      strFalse: "false",
      matrix: [
        [1, 2],
        ["a", "b"],
      ],
      nested: {
        emptyList: [],
        emptyMap: {},
        items: [{ flag: false, note: "  padded  " }],
      },
    };
    const formatted = formatParsedNested(roundTripSample);
    expect(formatted).toContain('empty: ""');
    expect(formatted).toContain('spaced: "  hi  "');
    expect(formatted).toContain('dash: "- item"');
    expect(formatted).toContain('bracket: "[1, 2]"');
    expect(formatted).toContain('brace: "{a: 1}"');
    expect(formatted).toContain('hash: "# comment"');
    expect(formatted).toContain('dquote: "\\"quoted\\""');
    expect(formatted).toContain("squote: \"'single'\"");
    expect(formatted).toContain("realNull: null");
    expect(formatted).toContain("realFalse: false");
    expect(formatted).toContain('strNull: "null"');
    expect(formatted).toContain('strFalse: "false"');
    expect(formatted).toContain("  - - 1\n    - 2");
    expect(Bun.YAML.parse(formatted)).toEqual(roundTripSample);
  });

  test("extractProperties always places queries last while keeping other properties in order", () => {
    const body = [
      "queries:",
      "  - how do I start",
      "  - heating decision",
      "tags:",
      "  - heating",
      "  - house",
      "date: 2026-12-27",
      "supersedes: First idea",
    ].join("\n");
    const raw = `---\n${body}\n---\nBody`;
    const fields = Bun.YAML.parse(body) as Record<string, unknown>;
    const entries = extractProperties(raw, fields, fixedOpts);
    expect(entries.map(e => e.key)).toEqual(["tags", "date", "supersedes", "queries"]);
    expect(isQueriesListEntry(entries[3]!)).toBe(true);
    expect(isQueriesListEntry(entries[0]!)).toBe(false);
    expect(isQueriesListEntry({ key: "queries", label: "queries", value: { kind: "list", items: [] } })).toBe(false);
    expect(isQueriesListEntry({ key: "queries", label: "queries", value: { kind: "text", text: "single" } })).toBe(false);
    expect(isQueriesListEntry({ key: "tags", label: "tags", value: { kind: "list", items: [{ kind: "text", text: "a" }] } })).toBe(false);
  });

  test("formatBytes prints plain human sizes and handles edge inputs", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-5)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1900)).toBe("1.9 KB");
    expect(formatBytes(12500)).toBe("13 KB");
    expect(formatBytes(2_400_000)).toBe("2.4 MB");
    expect(formatBytes(1_200_000_000)).toBe("1.2 GB");
  });

  test("tagChipValue and extractTagChipItems match tag normalization rules without splitting array items", () => {
    expect(tagChipValue("  #Heating  ")).toBe("Heating");
    expect(tagChipValue("home/boiler")).toBe("home/boiler");
    expect(tagChipValue("living room")).toBe("living room");
    expect(tagChipValue("")).toBeNull();
    expect(tagChipValue("   ")).toBeNull();
    expect(tagChipValue("#")).toBeNull();
    expect(tagChipValue("\ufefffocus")).toBeNull();
    expect(tagChipValue("bad\u200btag")).toBeNull();
    expect(tagChipValue("bad\u061ctag")).toBeNull();
    expect(tagChipValue("a".repeat(65))).toBeNull();
    expect(tagChipValue("é".repeat(32))).toBe("é".repeat(32)); // 64 UTF-8 bytes
    expect(tagChipValue("é".repeat(33))).toBeNull(); // 66 UTF-8 bytes

    const listEntry = {
      key: "tags",
      label: "tags",
      value: {
        kind: "list" as const,
        items: [
          { kind: "text" as const, text: "#heating" },
          { kind: "text" as const, text: "a, b" }, // array item stays unsplit!
          { kind: "tick" as const, checked: true, text: "Yes" },
        ],
      },
    };
    const listChips = extractTagChipItems(listEntry)!;
    expect(listChips.map(c => ({ text: c.text, tag: c.tag }))).toEqual([
      { text: "heating", tag: "heating" },
      { text: "a, b", tag: "a, b" },
      { text: "Yes", tag: null },
    ]);

    const strEntry = {
      key: "tags",
      label: "tags",
      value: { kind: "text" as const, text: " #Heating , living room , , \ufefffocus " },
    };
    const strChips = extractTagChipItems(strEntry)!;
    expect(strChips.map(c => ({ text: c.text, tag: c.tag }))).toEqual([
      { text: "Heating", tag: "Heating" },
      { text: "living room", tag: "living room" },
      { text: "\u2039U+FEFF\u203afocus", tag: null },
    ]);

    // extractProperties keeps raw tag values so escaped invisible/control characters stay non-clickable.
    const rawListExtracted = extractProperties("---\ntags:\n  - heating\n---\nBody", {
      tags: ["foo\u200bbar", "heating", "bad\u061ctag"],
    }, fixedOpts);
    const rawListChips = extractTagChipItems(rawListExtracted[0]!)!;
    expect(rawListChips.map(c => ({ text: c.text, tag: c.tag }))).toEqual([
      { text: "foo\u2039U+200B\u203abar", tag: null },
      { text: "heating", tag: "heating" },
      { text: "bad\u2039U+061C\u203atag", tag: null },
    ]);

    const rawStrExtracted = extractProperties("---\ntags: x\n---\nBody", {
      tags: " #Heating , \ufefffocus , a\nb , \ufeff ",
    }, fixedOpts);
    const rawStrChips = extractTagChipItems(rawStrExtracted[0]!)!;
    expect(rawStrChips.map(c => ({ text: c.text, tag: c.tag }))).toEqual([
      { text: "Heating", tag: "Heating" },
      { text: "\u2039U+FEFF\u203afocus", tag: null },
      { text: "a\u240ab", tag: null },
      { text: "\u2039U+FEFF\u203a", tag: null },
    ]);

    // At most 32 array tags are clickable, matching the per-note indexing limit.
    const manyTags = Array.from({ length: 35 }, (_, i) => `t${i}`);
    const manyExtracted = extractProperties("---\ntags:\n  - t0\n---\nBody", { tags: manyTags }, fixedOpts);
    const manyChips = extractTagChipItems(manyExtracted[0]!)!;
    expect(manyChips).toHaveLength(35);
    expect(manyChips.slice(0, 32).every(c => c.tag !== null)).toBe(true);
    expect(manyChips.slice(32).every(c => c.tag === null)).toBe(true);

    expect(extractTagChipItems({ key: "other", label: "other", value: { kind: "text", text: "a, b" } })).toBeNull();
    expect(extractTagChipItems({ key: "tags", label: "tags", value: { kind: "text", text: " , " } })).toBeNull();
  });

  test("extractSupersedesItems handles single string and list without comma splitting", () => {
    const { extractSupersedesItems } = require("../../apps/editor/properties") as typeof import("../../apps/editor/properties");
    const single = extractProperties("---\nsupersedes: Old heater, v1\n---\nBody", { supersedes: "Old heater, v1" }, fixedOpts);
    expect(extractSupersedesItems(single[0]!)).toEqual([{ text: "Old heater, v1", raw: "Old heater, v1" }]);

    const list = extractProperties("---\nsupersedes:\n  - Note A\n  - Note B\n---\nBody", { supersedes: ["Note A", " ", "Note B"] }, fixedOpts);
    expect(extractSupersedesItems(list[0]!)!.map(x => ({ text: x.text, raw: x.raw }))).toEqual([
      { text: "Note A", raw: "Note A" },
      { text: " ", raw: null },
      { text: "Note B", raw: "Note B" },
    ]);

    expect(extractSupersedesItems({ key: "other", label: "other", value: { kind: "text", text: "Note A" } })).toBeNull();
    expect(extractSupersedesItems({ key: "supersedes", label: "supersedes", value: { kind: "text", text: "   " } })).toBeNull();

    // Bare unquoted YAML `[[...]]` parsed by YAML as nested arrays.
    const bareSingle = extractProperties("---\nsupersedes: [[Old plan]]\n---\nBody", { supersedes: [["Old plan"]] }, fixedOpts);
    expect(extractSupersedesItems(bareSingle[0]!)!.map(x => ({ text: x.text, raw: x.raw }))).toEqual([
      { text: "[[Old plan]]", raw: "[[Old plan]]" },
    ]);
    const bareAlias = extractProperties("---\nsupersedes: [[Old plan|Shown]]\n---\nBody", { supersedes: [["Old plan|Shown"]] }, fixedOpts);
    expect(extractSupersedesItems(bareAlias[0]!)!.map(x => ({ text: x.text, raw: x.raw }))).toEqual([
      { text: "[[Old plan|Shown]]", raw: "[[Old plan|Shown]]" },
    ]);
    const bareMixed = extractProperties(
      "---\nsupersedes:\n  - [[Old plan]]\n  - Plain Note\n---\nBody",
      { supersedes: [[["Old plan"]], "Plain Note"] },
      fixedOpts,
    );
    expect(extractSupersedesItems(bareMixed[0]!)!.map(x => ({ text: x.text, raw: x.raw }))).toEqual([
      { text: "[[Old plan]]", raw: "[[Old plan]]" },
      { text: "Plain Note", raw: "Plain Note" },
    ]);
    const bareBadComma = extractProperties("---\nsupersedes: [[A, b]]\n---\nBody", { supersedes: [["A", "b"]] }, fixedOpts);
    expect(extractSupersedesItems(bareBadComma[0]!)).toBeNull();
    const bareBadColon = extractProperties("---\nsupersedes: [[Plan: one]]\n---\nBody", { supersedes: [[{"Plan": "one"}]] }, fixedOpts);
    expect(extractSupersedesItems(bareBadColon[0]!)).toBeNull();

    // Bare safe integers: accepted when raw decimal spelling is exact; ambiguous/non-integer/boolean/null stay ignored.
    const bareYear = extractProperties("---\nsupersedes: [[2026]]\n---\nBody", { supersedes: [[2026]] }, fixedOpts);
    expect(extractSupersedesItems(bareYear[0]!)!.map(x => ({ text: x.text, raw: x.raw }))).toEqual([
      { text: "[[2026]]", raw: "[[2026]]" },
    ]);
    const bareYearMixed = extractProperties(
      "---\nsupersedes:\n  - [[2026]]\n  - [[007]]\n  - Plain Note\n---\nBody",
      { supersedes: [[[2026]], [[7]], "Plain Note"] },
      fixedOpts,
    );
    expect(extractSupersedesItems(bareYearMixed[0]!)!.map(x => ({ text: x.text, raw: x.raw }))).toEqual([
      { text: "[[2026]]", raw: "[[2026]]" },
      { text: "- - 7", raw: null },
      { text: "Plain Note", raw: "Plain Note" },
    ]);
    for (const [raw, val] of [
      ["[[007]]", [[7]]],
      ["[[0x10]]", [[16]]],
      ["[[2026.5]]", [[2026.5]]],
      ["[[true]]", [[true]]],
      ["[[null]]", [[null]]],
    ] as const) {
      const badEntry = extractProperties(`---\nsupersedes: ${raw}\n---\nBody`, { supersedes: val }, fixedOpts);
      expect(extractSupersedesItems(badEntry[0]!)).toBeNull();
    }
  });
});

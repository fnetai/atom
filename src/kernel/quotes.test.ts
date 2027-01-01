// GR9: unit tests for pure quoted-title extraction in `src/kernel/quotes.ts`.

import { describe, expect, test } from "bun:test";
import { extractQuotedTitles, QUOTE_MAX_PER_ATOM } from "./quotes";

describe("GR9 extractQuotedTitles", () => {
  test("extracts straight and curly single-line quotes, entities, and inline emphasis", () => {
    const md = [
      'We discussed "First idea for heating" and \u201cSecond Plan\u201d today.',
      'Also read "R&D Plan" and *"Emphasis Plan"* and **\u201cBold Idea\u201d**.',
    ].join("\n\n");
    expect(extractQuotedTitles(md)).toEqual([
      { key: "first idea for heating", target: "First idea for heating" },
      { key: "second plan", target: "Second Plan" },
      { key: "r&d plan", target: "R&D Plan" },
      { key: "emphasis plan", target: "Emphasis Plan" },
      { key: "bold idea", target: "Bold Idea" },
    ]);
  });

  test("excludes frontmatter, code blocks, inline code, links, wiki-links, and HTML attributes", () => {
    const md = [
      "---",
      'title: "In Frontmatter"',
      "queries:",
      '  - "In Queries"',
      "---",
      "",
      'Inline `"In Inline Code"` here.',
      "",
      "```md",
      '"In Fenced Code"',
      "```",
      "",
      'A link ["In Link Label"](Other.md "In Link Title") and ![img](pic.png "In Img Title") and [["In Wiki Link"]].',
      '"Real Prose Quote"',
    ].join("\n");
    expect(extractQuotedTitles(md)).toEqual([
      { key: "real prose quote", target: "Real Prose Quote" },
    ]);
  });

  test("rejects multiline spans, slashes, <3 code points, duplicates, and keeps paired quotes past unmatched other style", () => {
    const md = [
      '"Line one',
      'line two"',
      'Short "ab" and "  x  " and slash "dir/Note" are dropped.',
      'Same "İstanbul Planı" and "istanbul plani" deduplicate.',
      'Kept "  İzmir  " (5 cp after trim).',
      'A 5" bolt and \u201cTarget Plan\u201d.',
      '\u201cUnclosed and "Other Plan".',
    ].join("\n");
    expect(extractQuotedTitles(md)).toEqual([
      { key: "istanbul plani", target: "İstanbul Planı" },
      { key: "izmir", target: "İzmir" },
      { key: "target plan", target: "Target Plan" },
      { key: "other plan", target: "Other Plan" },
    ]);
  });

  test("caps at 64 unique spans in first-occurrence order", () => {
    const md = Array.from({ length: 80 }, (_, i) => `"Title ${i + 1}"`).join(" ");
    const out = extractQuotedTitles(md);
    expect(out.length).toBe(QUOTE_MAX_PER_ATOM);
    expect(out[0]?.key).toBe("title 1");
    expect(out[63]?.key).toBe("title 64");
  });
});

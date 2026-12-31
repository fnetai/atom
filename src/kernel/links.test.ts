// GR1, GR2, GR3: unit tests for pure Markdown wiki-link and path-link parsing (`src/kernel/links.ts`).

import { describe, expect, test } from "bun:test";
import { LINK_KEY_MAX_BYTES, LINK_MAX_PER_NOTE, LINK_PARSER_FINGERPRINT, normalizeLinkTarget, parseLinks } from "./links";

describe("GR1–GR3: pure link parser", () => {
  test("exports stable fingerprint and caps", () => {
    expect(LINK_PARSER_FINGERPRINT).toBe("links-v1");
    expect(LINK_MAX_PER_NOTE).toBe(500);
    expect(LINK_KEY_MAX_BYTES).toBe(255);
  });

  test("parses wiki-links with and without display text and strips fragments", () => {
    const out = parseLinks("See [[Plan]], [[Roadmap|Q2 Plan]], and [[Notes#Summary]].");
    expect(out).toEqual([
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
      { key: "roadmap", target: "Roadmap", isPath: false, kind: "wiki" },
      { key: "notes", target: "Notes", isPath: false, kind: "wiki" },
    ]);
  });

  test("parses Markdown links, path links, %20 spaces, angle destinations, titles, and balanced parens", () => {
    const md = [
      "[Doc](Plan.md)",
      "[Rel](../plans/My%20Plan.md)",
      "[Angle](<../folder/A B.md>)",
      '[Title](Guide.md "Optional title")',
      "[Parens](Notes(1).md)",
      "[Same](Plan.md#top)",
      "[Query](Spec.md?view=raw)",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "plan.md", target: "Plan.md", isPath: false, kind: "markdown" },
      { key: "../plans/my plan.md", target: "../plans/My Plan.md", isPath: true, kind: "markdown" },
      { key: "../folder/a b.md", target: "../folder/A B.md", isPath: true, kind: "markdown" },
      { key: "guide.md", target: "Guide.md", isPath: false, kind: "markdown" },
      { key: "notes(1).md", target: "Notes(1).md", isPath: false, kind: "markdown" },
      { key: "spec.md", target: "Spec.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("skips images, external schemes, protocol-relative URLs, fragments, and query-only links", () => {
    const md = [
      "![Diagram](diagram.png)",
      "![Alt]([[NotALink]])",
      "[Web](https://example.com/a)",
      "[Http](http://example.com/b)",
      "[Mail](mailto:hi@example.com)",
      "[Proto](//example.com/c)",
      "[Hash](#section)",
      "[Q](?tab=1)",
      "[[#heading]]",
      "[[https://example.com]]",
      "[[  ]]",
      "[Empty]()",
      "[Keep](Real.md)",
    ].join("\n");
    expect(parseLinks(md)).toEqual([{ key: "real.md", target: "Real.md", isPath: false, kind: "markdown" }]);
  });

  test("skips fenced code blocks (backtick and tilde), inline code spans, and escaped brackets", () => {
    const md = [
      "```md",
      "[[InsideFence]] [Nope](nope.md)",
      "```",
      "~~~",
      "[[InsideTilde]]",
      "~~~",
      "Inline `[[InsideInline]]` and `[Code](code.md)` and ``[[Double]]``.",
      "Escaped \\[[EscapedWiki]] and \\[EscapedMd](esc.md).",
      "Real [[After]].",
    ].join("\n");
    expect(parseLinks(md)).toEqual([{ key: "after", target: "After", isPath: false, kind: "wiki" }]);
  });

  test("folds Unicode and Turkish I/ı/İ/i identically and deduplicates by key", () => {
    const out = parseLinks("[[ISTANBUL]] [[İstanbul]] [[istanbul]] [[ıstanbul]] [[CAFÉ]] [[café]]");
    expect(out).toEqual([
      { key: "istanbul", target: "ISTANBUL", isPath: false, kind: "wiki" },
      { key: "café", target: "CAFÉ", isPath: false, kind: "wiki" },
    ]);
  });

  test("drops targets whose folded UTF-8 key exceeds 255 bytes and caps unique links at 500", () => {
    const longAscii = "a".repeat(256);
    const exactAscii = "b".repeat(255);
    const longUtf8 = "é".repeat(128); // 256 UTF-8 bytes
    expect(normalizeLinkTarget(longAscii, "wiki")).toBeNull();
    expect(normalizeLinkTarget(longUtf8, "wiki")).toBeNull();
    expect(normalizeLinkTarget(exactAscii, "wiki")?.key).toBe(exactAscii);

    const many = Array.from({ length: 540 }, (_, i) => `[[Note ${i}]]`).join(" ");
    const out = parseLinks(many);
    expect(out).toHaveLength(500);
    expect(out[0]?.key).toBe("note 0");
    expect(out[499]?.key).toBe("note 499");
  });

  test("keeps path links flagged isPath true and name links false", () => {
    expect(normalizeLinkTarget("../plans/Plan.md", "markdown")).toEqual({
      key: "../plans/plan.md",
      target: "../plans/Plan.md",
      isPath: true,
    });
    expect(normalizeLinkTarget("plans/Plan", "wiki")).toEqual({
      key: "plans/plan",
      target: "plans/Plan",
      isPath: true,
    });
    expect(normalizeLinkTarget("Plan", "wiki")).toEqual({
      key: "plan",
      target: "Plan",
      isPath: false,
    });
  });

  test("skips top-of-file YAML frontmatter (BOM, ---, ...) and keeps wiki %20 literal", () => {
    const fmDash = "---\nqueries:\n  - \"[[InsideFm]]\"\n---\n\nSee [[Body]] and [Doc](My%20Note.md) and [[100%20Note]].\n";
    expect(parseLinks(fmDash)).toEqual([
      { key: "body", target: "Body", isPath: false, kind: "wiki" },
      { key: "my note.md", target: "My Note.md", isPath: false, kind: "markdown" },
      { key: "100%20note", target: "100%20Note", isPath: false, kind: "wiki" },
    ]);

    const fmDots = "\uFEFF---\r\nrelated: \"[Ignored](ignored.md)\"\r\n...\r\n[[Real]].\r\n";
    expect(parseLinks(fmDots)).toEqual([{ key: "real", target: "Real", isPath: false, kind: "wiki" }]);
    expect(parseLinks("---\n[[UnclosedFm]]\n")).toEqual([]);
  });

  test("handles malformed and adversarial inputs quickly without throwing", () => {
    const unclosed = "[[".repeat(20_000) + "[label](".repeat(20_000) + "`".repeat(5_000) + "[[Done]]";
    const t0 = performance.now();
    const out = parseLinks(unclosed);
    const ms = performance.now() - t0;
    expect(out).toEqual([{ key: "done", target: "Done", isPath: false, kind: "wiki" }]);
    expect(ms).toBeLessThan(500);
  });

  test("handles a 1 MiB note with 500 links well under budget", () => {
    const links = Array.from({ length: 500 }, (_, i) => `[[Doc ${i}]]`).join(" ");
    const padding = "word ".repeat(200_000);
    const doc = `${links}\n\n${padding}`;
    expect(doc.length).toBeGreaterThan(1_000_000);
    const t0 = performance.now();
    const out = parseLinks(doc);
    const ms = performance.now() - t0;
    expect(out).toHaveLength(500);
    expect(ms).toBeLessThan(200);
  });
});

// GR1, GR2, GR3: unit tests for pure Markdown wiki-link and path-link parsing (`src/kernel/links.ts`).

import { describe, expect, test } from "bun:test";
import {
  LINK_KEY_MAX_BYTES,
  LINK_MAX_PER_NOTE,
  LINK_PARSER_FINGERPRINT,
  normalizeLinkTarget,
  parseLinks,
  parseLinksCounted,
} from "./links";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

  test("handles colons in wiki-links, escaped table pipes, and Markdown link escaping (B2, B3, B5)", () => {
    const md = [
      "[[Re: budget]]",
      "[[Meeting: Monday]]",
      "[[mailto:hi@example.com]]",
      "[[https://example.com/a]]",
      "[[Plan\\|the plan]]",
      "[Escaped](Notes\\(1\\).md)",
      "[Backslash](a\\.b\\-c.md)",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "re: budget", target: "Re: budget", isPath: false, kind: "wiki" },
      { key: "meeting: monday", target: "Meeting: Monday", isPath: false, kind: "wiki" },
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
      { key: "notes(1).md", target: "Notes(1).md", isPath: false, kind: "markdown" },
      { key: "a.b-c.md", target: "a.b-c.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("decodes full percent-encoding per segment and rejects decoded / or control chars (B4, C1)", () => {
    const md = [
      "[Ozet](%C3%96zet.md)",
      "[CSharp](C%23%20notes.md)",
      "[Pipe](A%7CB.md)",
      "[BadPct](bad%ZZname.md)",
      "[SlashInSeg](dir/a%2Fb.md)",
      "[CtrlInSeg](dir/a%00b.md)",
      "[CtrlTab](dir/a%09b.md)",
      "[Rooted](/notes/Plan.md)",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "özet.md", target: "Özet.md", isPath: false, kind: "markdown" },
      { key: "c# notes.md", target: "C# notes.md", isPath: false, kind: "markdown" },
      { key: "a|b.md", target: "A|B.md", isPath: false, kind: "markdown" },
      { key: "bad%zzname.md", target: "bad%ZZname.md", isPath: false, kind: "markdown" },
      { key: "/notes/plan.md", target: "/notes/Plan.md", isPath: true, kind: "markdown" },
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

  test("link inside a longer label keeps the inner link only (C3) and handles wrapped labels and nested brackets", () => {
    expect(parseLinks("[see [[Plan]] here](x.md)")).toEqual([
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
    ]);
    expect(parseLinks("[see [Inner](inner.md) here](outer.md)")).toEqual([
      { key: "inner.md", target: "inner.md", isPath: false, kind: "markdown" },
    ]);
    expect(parseLinks("[wrapped\nlabel](w.md)")).toEqual([
      { key: "w.md", target: "w.md", isPath: false, kind: "markdown" },
    ]);
    expect(parseLinks("[wrapped\n\nnot a link](nope.md)")).toEqual([]);
    expect(parseLinks("[[1](a.md), [2](b.md)]")).toEqual([
      { key: "a.md", target: "a.md", isPath: false, kind: "markdown" },
      { key: "b.md", target: "b.md", isPath: false, kind: "markdown" },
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

  test("skips fenced code blocks and inline code spans without letting a lone backtick cross paragraphs (B1)", () => {
    const md = [
      "```md",
      "[[InsideFence]] [Nope](nope.md)",
      "```",
      "~~~",
      "[[InsideTilde]]",
      "~~~",
      "Inline `[[InsideInline]]` and `[Code](code.md)` and ``[[Double]]``.",
      "Escaped \\[[EscapedWiki]] and \\[EscapedMd](esc.md).",
      "Press the ` key.",
      "",
      "See [[Plan]].",
      "",
      "Another ` here.",
    ].join("\n");
    expect(parseLinks(md)).toEqual([{ key: "plan", target: "Plan", isPath: false, kind: "wiki" }]);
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
    const fmDash = '---\nqueries:\n  - "[[InsideFm]]"\n---\n\nSee [[Body]] and [Doc](My%20Note.md) and [[100%20Note]].\n';
    expect(parseLinks(fmDash)).toEqual([
      { key: "body", target: "Body", isPath: false, kind: "wiki" },
      { key: "my note.md", target: "My Note.md", isPath: false, kind: "markdown" },
      { key: "100%20note", target: "100%20Note", isPath: false, kind: "wiki" },
    ]);

    const fmDots = '\uFEFF---\r\nrelated: "[Ignored](ignored.md)"\r\n...\r\n[[Real]].\r\n';
    expect(parseLinks(fmDots)).toEqual([{ key: "real", target: "Real", isPath: false, kind: "wiki" }]);
    expect(parseLinks("---\n[[UnclosedFm]]\n")).toEqual([]);
  });

  test("strictly linear step count across all adversarial shapes and seeded fuzz (A)", () => {
    const MAX_FACTOR = 16;
    const checkLinear = (label: string, input: string) => {
      const { steps } = parseLinksCounted(input);
      expect([label, steps <= MAX_FACTOR * Math.max(1, input.length), steps, input.length]).toEqual([
        label,
        true,
        steps,
        input.length,
      ]);
    };

    for (const n of [65_536, 131_072, 262_144]) {
      checkLinear(`open-bracket-${n}`, "[a".repeat(n / 2) + "]");
      checkLinear(`nested-paren-${n}`, "[a]((".repeat(n / 5) + ")");
      checkLinear(`unclosed-angle-${n}`, "[a](<".repeat(n / 5) + ")");
      checkLinear(`newline-double-bracket-${n}`, "\n[[".repeat(n / 3));
      checkLinear(`newline-open-angle-${n}`, "[](<\n".repeat(n / 5));
    }

    // Seeded repetition of short random token units (1..6 tokens) up to 256 KiB.
    const unitTokens = ["[", "]", "[[", "]]", "(", ")", "<", ">", "\n", "`", "\\", "!", "a", " "];
    const unitRng = mulberry32(0x2468ace1);
    for (let trial = 0; trial < 20; trial++) {
      const k = 1 + Math.floor(unitRng() * 6);
      let unit = "";
      for (let j = 0; j < k; j++) unit += unitTokens[Math.floor(unitRng() * unitTokens.length)]!;
      const repeated = unit.repeat(Math.ceil(131_072 / Math.max(1, unit.length))).slice(0, 131_072);
      checkLinear(`repeat-unit-${trial}`, repeated);
    }

    // Growing runs of backticks on one paragraph (unmatched and mixed).
    let backticks = "";
    for (let k = 1; k <= 250; k++) backticks += "`".repeat(k) + "a";
    checkLinear("growing-backticks", backticks);

    // Seeded random mix of syntax-heavy characters and newlines.
    const alphabet = "[]()<>\\`!|a \n";
    const rng = mulberry32(0x13579bdf);
    let fuzz = "";
    for (let i = 0; i < 200_000; i++) fuzz += alphabet[Math.floor(rng() * alphabet.length)]!;
    checkLinear("seeded-fuzz-200k", fuzz);

    // Original unclosed mix still finds trailing [[Done]].
    const unclosed = "[[".repeat(20_000) + "[label](".repeat(20_000) + "`".repeat(5_000) + "[[Done]]";
    const res = parseLinksCounted(unclosed);
    expect(res.links).toEqual([{ key: "done", target: "Done", isPath: false, kind: "wiki" }]);
    expect(res.steps).toBeLessThanOrEqual(MAX_FACTOR * unclosed.length);
  });

  test("agrees with Bun.markdown.render link callbacks on 2,000 seeded small notes", () => {
    const pieces = ["[", "]", "(", ")", "<", ">", "`", "\n", "\n\n", "a", "b", " ", "x.md", "y.md", "z/p.md", "\\"];
    const rng = mulberry32(0xfeedface);
    const t0 = performance.now();
    for (let n = 0; n < 2_000; n++) {
      const count = 4 + Math.floor(rng() * 14);
      let note = "";
      for (let j = 0; j < count; j++) {
        const pick = rng();
        if (pick < 0.25) note += `[lbl${j}](n${j % 4}.md)`;
        else if (pick < 0.35) note += `[wrap\nlbl${j}](w${j % 3}.md)`;
        else note += pieces[Math.floor(rng() * pieces.length)]!;
      }
      // Keep out of HTML comments / indented blocks / unclosed frontmatter where rules explicitly differ.
      if (note.startsWith("---") || note.includes("    ")) continue;
      const oracle = new Set<string>();
      Bun.markdown.render(note, {
        link: (_children, { href }) => {
          const norm = normalizeLinkTarget(href, "markdown");
          if (norm !== null) oracle.add(norm.key);
          return "";
        },
      });
      const ours = new Set(parseLinks(note).filter(l => l.kind === "markdown").map(l => l.key));
      // Every link Bun finds in simple non-indented text (outside outer-label wraps) should agree.
      for (const k of oracle) {
        if (!ours.has(k)) {
          // Allow the documented GR1 difference: outer link dropped when a nested link appears in its label.
          const hasInner = note.includes("[[") || /\[[^\]]*\[[^\]]+\]\([^)]+\)[^\]]*\]\(/.test(note);
          if (!hasInner) expect([note, [...oracle], [...ours]]).toEqual([note, [...ours], [...ours]]);
        }
      }
    }
    expect(performance.now() - t0).toBeLessThan(1_000);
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

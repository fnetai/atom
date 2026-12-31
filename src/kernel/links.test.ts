// GR1, GR2, GR3: unit tests for pure Markdown wiki-link and path-link parsing (`src/kernel/links.ts`).

import { describe, expect, test } from "bun:test";
import { FOLDING } from "./fold";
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
  test("exports fingerprint covering FOLDING and stable caps", () => {
    expect(LINK_PARSER_FINGERPRINT).toBe(`links-v1:${FOLDING}`);
    expect(LINK_MAX_PER_NOTE).toBe(500);
    expect(LINK_KEY_MAX_BYTES).toBe(255);
  });

  test("parses wiki-links with and without display text, embedded ![[Plan]], triple brackets, and fragments", () => {
    const out = parseLinks("See [[Plan]], [[Roadmap|Q2 Plan]], [[Notes#Summary]], ![[Diagram]], and [[[Nested]]].");
    expect(out).toEqual([
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
      { key: "roadmap", target: "Roadmap", isPath: false, kind: "wiki" },
      { key: "notes", target: "Notes", isPath: false, kind: "wiki" },
      { key: "diagram", target: "Diagram", isPath: false, kind: "wiki" },
      { key: "nested", target: "Nested", isPath: false, kind: "wiki" },
    ]);
  });

  test("handles colons in wiki-links, escaped table pipes, and Markdown link escaping", () => {
    const md = [
      "[[Re: budget]]",
      "[[Meeting: Monday]]",
      "[[mailto:hi@example.com]]",
      "[[https://example.com/a]]",
      "[[Plan\\|the plan]]",
      "[Escaped](Notes\\(1\\).md)",
      "[Backslash](a\\.b\\-c.md)",
      "[EscapedHash](C\\#.md)",
      "[EscapedHashAndFrag](C\\#2.md#sec)",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "re: budget", target: "Re: budget", isPath: false, kind: "wiki" },
      { key: "meeting: monday", target: "Meeting: Monday", isPath: false, kind: "wiki" },
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
      { key: "notes(1).md", target: "Notes(1).md", isPath: false, kind: "markdown" },
      { key: "a.b-c.md", target: "a.b-c.md", isPath: false, kind: "markdown" },
      { key: "c#.md", target: "C#.md", isPath: false, kind: "markdown" },
      { key: "c#2.md", target: "C#2.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("decodes destinations in order (cut #/?, unescape backslashes, split /, percent-decode) and rejects bad UTF-8 or empty steps", () => {
    const md = [
      "[Ozet](%C3%96zet.md)",
      "[CSharp](C%23%20notes.md)",
      "[QueryChar](A%3FB.md)",
      "[Pipe](A%7CB.md)",
      "[PctBackslash](a%5C_b.md)",
      "[BadPctKeep](My%20bad%ZZ.md)",
      "[BadUtf8](dir/a%FFb.md)",
      "[SlashInSeg](dir/a%2Fb.md)",
      "[CtrlInSeg](dir/a%00b.md)",
      "[CtrlTab](dir/a%09b.md)",
      "[EmptyDouble](a//b.md)",
      "[EmptyTrail](plans/)",
      "[EmptySlashOnly](/)",
      "[Rooted](/notes/Plan.md)",
      "[[a//b]]",
      "[[plans/]]",
      "[[/]]",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "özet.md", target: "Özet.md", isPath: false, kind: "markdown" },
      { key: "c# notes.md", target: "C# notes.md", isPath: false, kind: "markdown" },
      { key: "a?b.md", target: "A?B.md", isPath: false, kind: "markdown" },
      { key: "a|b.md", target: "A|B.md", isPath: false, kind: "markdown" },
      { key: "a\\_b.md", target: "a\\_b.md", isPath: false, kind: "markdown" },
      { key: "my bad%zz.md", target: "My bad%ZZ.md", isPath: false, kind: "markdown" },
      { key: "/notes/plan.md", target: "/notes/Plan.md", isPath: true, kind: "markdown" },
    ]);
  });

  test("rejects trailing junk after destinations and accepts valid quoted or parenthesized titles including wrapped ones", () => {
    const rejected = [
      "[plan](My Plan.md)",
      "[note](see Plan later)",
      "[a](Plan.md title)",
      "[a](<b.md> junk)",
      "[a](Plan.md \"t\" extra)",
      "[a](Plan.md (bad(title)))",
      "[a](Plan.md\n\n\"after blank\")",
    ].join("\n\n");
    expect(parseLinks(rejected)).toEqual([]);

    const accepted = [
      '[DQuote](Guide.md "Optional title")',
      "[SQuote](Spec.md 'Single title')",
      "[ParenTitle](Notes.md (Paren title))",
      '[AngleTitle](<../folder/A B.md> "With title")',
      '[WrappedTitle](Wrap.md\n"Title on next line")',
      "[WrappedDest](\nNextLine.md\n)",
      "[EmptyAngle](<> \"t\")",
    ].join("\n\n");
    expect(parseLinks(accepted)).toEqual([
      { key: "guide.md", target: "Guide.md", isPath: false, kind: "markdown" },
      { key: "spec.md", target: "Spec.md", isPath: false, kind: "markdown" },
      { key: "notes.md", target: "Notes.md", isPath: false, kind: "markdown" },
      { key: "../folder/a b.md", target: "../folder/A B.md", isPath: true, kind: "markdown" },
      { key: "wrap.md", target: "Wrap.md", isPath: false, kind: "markdown" },
      { key: "nextline.md", target: "NextLine.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("parses Markdown links, path links, %20 spaces, angle destinations, balanced parens, and . / .. as paths", () => {
    const md = [
      "[Doc](Plan.md)",
      "[Rel](../plans/My%20Plan.md)",
      "[Angle](<../folder/A B.md>)",
      "[Parens](Notes(1).md)",
      "[Same](Plan.md#top)",
      "[Query](Spec.md?view=raw)",
      "[Here](.)",
      "[Up](..)",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "plan.md", target: "Plan.md", isPath: false, kind: "markdown" },
      { key: "../plans/my plan.md", target: "../plans/My Plan.md", isPath: true, kind: "markdown" },
      { key: "../folder/a b.md", target: "../folder/A B.md", isPath: true, kind: "markdown" },
      { key: "notes(1).md", target: "Notes(1).md", isPath: false, kind: "markdown" },
      { key: "spec.md", target: "Spec.md", isPath: false, kind: "markdown" },
      { key: ".", target: ".", isPath: true, kind: "markdown" },
      { key: "..", target: "..", isPath: true, kind: "markdown" },
    ]);
  });

  test("link inside a longer label keeps the inner link only and handles wrapped labels and nested brackets", () => {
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

  test("includes links inside HTML comments and 4-space indented blocks", () => {
    const md = [
      "<!-- hidden [[CommentWiki]] and [C](comment.md) -->",
      "",
      "    [[IndentedWiki]] and [I](indented.md)",
      "",
      "Visible [[After]].",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "commentwiki", target: "CommentWiki", isPath: false, kind: "wiki" },
      { key: "comment.md", target: "comment.md", isPath: false, kind: "markdown" },
      { key: "indentedwiki", target: "IndentedWiki", isPath: false, kind: "wiki" },
      { key: "indented.md", target: "indented.md", isPath: false, kind: "markdown" },
      { key: "after", target: "After", isPath: false, kind: "wiki" },
    ]);
  });

  test("skips images, external schemes, protocol-relative URLs, fragments, query-only links, and lone surrogates", () => {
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
    expect(normalizeLinkTarget("bad\uD800pair", "wiki")).toBeNull();
    expect(normalizeLinkTarget("bad\uDC00pair", "markdown")).toBeNull();
    expect(parseLinks("[[\uD800]] [[\uDC00]]")).toEqual([]);
  });

  test("skips fenced code blocks and inline code spans, closing spans on backslash-before-backtick and block starts", () => {
    const md = [
      "```md",
      "[[InsideFence]] [Nope](nope.md)",
      "```",
      "~~~",
      "[[InsideTilde]]",
      "~~~",
      "Inline `[[InsideInline]]` and `[Code](code.md)` and ``[[Double]]``.",
      "Path `C:\\dir\\` see [p](Plan.md)",
      "Escaped \\[[EscapedWiki]] and \\[EscapedMd](esc.md).",
      "Press the ` key.",
      "",
      "See [[AfterBlank]].",
      "",
      "Open ` span",
      "# Heading [[AfterHeading]]",
      "Open ` span",
      "> Quote [[AfterQuote]]",
      "Open ` span",
      "- Item [[AfterList]]",
      "Open ` span",
      "```",
      "fence",
      "```",
      "[[AfterFence]]",
      "a \\\n```\n[c](e.md)\n```",
      "# [wrapped\nlabel](w.md)",
      "a\n===\n[afterSetext](s.md)",
    ].join("\n");
    expect(parseLinks(md)).toEqual([
      { key: "plan.md", target: "Plan.md", isPath: false, kind: "markdown" },
      { key: "afterblank", target: "AfterBlank", isPath: false, kind: "wiki" },
      { key: "afterheading", target: "AfterHeading", isPath: false, kind: "wiki" },
      { key: "afterquote", target: "AfterQuote", isPath: false, kind: "wiki" },
      { key: "afterlist", target: "AfterList", isPath: false, kind: "wiki" },
      { key: "afterfence", target: "AfterFence", isPath: false, kind: "wiki" },
      { key: "s.md", target: "s.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("folds Unicode and Turkish I/ı/İ/i identically and deduplicates by key", () => {
    const out = parseLinks("[[ISTANBUL]] [[İstanbul]] [[istanbul]] [[ıstanbul]] [[CAFÉ]] [[café]]");
    expect(out).toEqual([
      { key: "istanbul", target: "ISTANBUL", isPath: false, kind: "wiki" },
      { key: "café", target: "CAFÉ", isPath: false, kind: "wiki" },
    ]);
  });

  test("drops targets whose folded UTF-8 key exceeds 255 bytes, guards combining-mark NFC, and caps unique links at 500", () => {
    const longAscii = "a".repeat(256);
    const exactAscii = "b".repeat(255);
    const longUtf8 = "é".repeat(128); // 256 UTF-8 bytes
    expect(normalizeLinkTarget(longAscii, "wiki")).toBeNull();
    expect(normalizeLinkTarget(longUtf8, "wiki")).toBeNull();
    expect(normalizeLinkTarget(exactAscii, "wiki")?.key).toBe(exactAscii);

    const marks = `[[a${"\u0301".repeat(64_000)}]]`;
    const t0 = performance.now();
    const res = parseLinksCounted(marks);
    expect(res.links).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(res.steps).toBeLessThanOrEqual(16 * marks.length);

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
    expect(normalizeLinkTarget(".", "wiki")).toEqual({
      key: ".",
      target: ".",
      isPath: true,
    });
    expect(normalizeLinkTarget("..", "markdown")).toEqual({
      key: "..",
      target: "..",
      isPath: true,
    });
    expect(normalizeLinkTarget("Plan", "wiki")).toEqual({
      key: "plan",
      target: "Plan",
      isPath: false,
    });
  });

  test("skips top-of-file YAML frontmatter and treats unclosed --- as ordinary text unless truncated", () => {
    const fmDash = '---\nqueries:\n  - "[[InsideFm]]"\n---\n\nSee [[Body]] and [Doc](My%20Note.md) and [[100%20Note]].\n';
    expect(parseLinks(fmDash)).toEqual([
      { key: "body", target: "Body", isPath: false, kind: "wiki" },
      { key: "my note.md", target: "My Note.md", isPath: false, kind: "markdown" },
      { key: "100%20note", target: "100%20Note", isPath: false, kind: "wiki" },
    ]);

    const fmDots = '\uFEFF---\r\nrelated: "[Ignored](ignored.md)"\r\n...\r\n[[Real]].\r\n';
    expect(parseLinks(fmDots)).toEqual([{ key: "real", target: "Real", isPath: false, kind: "wiki" }]);

    // Unclosed `---` matches `parseMarkdownHeadings`: ordinary text unless truncated.
    const unclosed = "---\n[[Ordinary]]\n";
    expect(parseLinks(unclosed)).toEqual([{ key: "ordinary", target: "Ordinary", isPath: false, kind: "wiki" }]);
    expect(parseLinks(unclosed, { truncated: true })).toEqual([]);
  });

  test("strictly linear step count across all adversarial shapes and seeded fuzz", () => {
    const MAX_FACTOR = 20;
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
      checkLinear(`unclosed-title-dq-${n}`, '[a](b "'.repeat(n / 7));
      checkLinear(`unclosed-title-sq-${n}`, "[a](b '".repeat(n / 7));
    }

    // Seeded repetition of short random token units (1..6 tokens) up to 128 KiB.
    const unitTokens = ["[", "]", "[[", "]]", "(", ")", "<", ">", "\n", "`", "\\", "!", "a", " ", '"', "'"];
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
    const alphabet = "[]()<>\\`!|a \n\"'";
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

  test("agrees bidirectionally with Bun.markdown.render link callbacks on 3,000 seeded notes", () => {
    const pieces = [
      "[",
      "]",
      "(",
      ")",
      "<",
      ">",
      "`",
      "\\`",
      "\\\n",
      "\\\n```\n[c](e.md)\n```",
      "\n",
      "\n\n",
      "\n# h\n",
      "\n# [wrapped\nlabel](w.md)\n",
      "\n> q\n",
      "\n- x\n",
      "\n===\n",
      "a",
      "b",
      " ",
      "x.md",
      "My Plan.md",
      "see Plan later",
      "junk",
      '"t"',
      "'t'",
      "(t)",
      '\n"t"',
      "z/p.md",
      "\\",
    ];
    const rng = mulberry32(0xfeedface);
    const t0 = performance.now();
    for (let n = 0; n < 3_000; n++) {
      const count = 4 + Math.floor(rng() * 14);
      let note = "";
      for (let j = 0; j < count; j++) {
        const pick = rng();
        if (pick < 0.2) note += `[lbl${j}](n${j % 4}.md)`;
        else if (pick < 0.28) note += `[lbl${j}](My Plan.md)`;
        else if (pick < 0.36) note += `[lbl${j}](p${j % 3}.md "t")`;
        else if (pick < 0.42) note += `[lbl${j}](w${j % 3}.md\n"t")`;
        else if (pick < 0.48) note += `[wrap\nlbl${j}](u${j % 3}.md)`;
        else note += pieces[Math.floor(rng() * pieces.length)]!;
      }
      // Exclude syntax where GR1 explicitly differs from Bun (front matter, 4-space indent, HTML comments, `[[`, entities, nested links).
      if (
        note.startsWith("---") ||
        note.includes("    ") ||
        note.includes("<!--") ||
        note.includes("[[") ||
        note.includes("&") ||
        note.includes("\t")
      ) {
        continue;
      }
      const oracle = new Set<string>();
      let hasOuterNestedLink = false;
      Bun.markdown.render(note, {
        link: (children, { href }) => {
          // Detect Bun passing an outer link that wraps an inner link (where GR1 keeps the inner link only).
          if (children.includes("\u0001")) hasOuterNestedLink = true;
          const norm = normalizeLinkTarget(href, "markdown");
          if (norm !== null) oracle.add(norm.key);
          return "\u0001";
        },
      });
      if (hasOuterNestedLink) continue;
      // Also skip notes containing bare autolinks/angle-bracketed links like `<x.md>` or unescaped `![`.
      const ours = new Set(parseLinks(note).filter(l => l.kind === "markdown").map(l => l.key));
      expect([...ours].sort()).toEqual([...oracle].sort());
    }
    expect(performance.now() - t0).toBeLessThan(2_000);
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

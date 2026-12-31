// GR1, GR2, GR3: tests for `extractLinks` (`Bun.markdown.html` + pre-parse guards + behavioral fingerprint).

import { describe, expect, test } from "bun:test";
import { FOLDING } from "./fold";
import { guardMarkdownInput } from "./links-guard";
import {
  LINK_FINGERPRINT_SAMPLES,
  LINK_KEY_MAX_BYTES,
  LINK_MAX_PER_NOTE,
  LINK_PARSER_FINGERPRINT,
  extractLinks,
  normalizeLinkTarget,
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

describe("GR1–GR3: Bun.markdown.html link extractor", () => {
  test("exports stable caps and deterministic behavioral fingerprint covering FOLDING", () => {
    expect(LINK_MAX_PER_NOTE).toBe(500);
    expect(LINK_KEY_MAX_BYTES).toBe(255);
    expect(LINK_PARSER_FINGERPRINT).toMatch(/^[0-9a-f]{16}$/);

    const results = LINK_FINGERPRINT_SAMPLES.map(s => extractLinks(s));
    const expected = new Bun.CryptoHasher("sha256")
      .update(`links-v1\0${FOLDING}\0${JSON.stringify(results)}`)
      .digest("hex")
      .slice(0, 16);
    if (LINK_PARSER_FINGERPRINT !== expected) {
      throw new Error(`LINK_PARSER_FINGERPRINT mismatch: got ${LINK_PARSER_FINGERPRINT}, expected ${expected}`);
    }
    expect(LINK_PARSER_FINGERPRINT).toBe(expected);
    // Pin sample output hash so a Bun parser change prints which samples moved.
    const sampleHash = new Bun.CryptoHasher("sha256").update(JSON.stringify(results)).digest("hex").slice(0, 16);
    const EXPECTED_SAMPLE_HASH = "57859950f02b2218";
    if (sampleHash !== EXPECTED_SAMPLE_HASH) {
      console.error("LINK_FINGERPRINT_SAMPLES output changed:", JSON.stringify(LINK_FINGERPRINT_SAMPLES.map((s, i) => ({ s, out: results[i] }))));
    }
    expect(sampleHash).toBe(EXPECTED_SAMPLE_HASH);
  });

  test("parses wiki-links, aliases, tables, embedded ![[Plan]], nested brackets, and trailing backslash outside tables", () => {
    const out = extractLinks([
      "See [[Plan]], [[Roadmap|Q2 Plan]], [[Notes#Summary]], ![[Diagram]], and [[[Nested]]].",
      "[[Plan\\|the plan]]",
      "| Col |",
      "| --- |",
      "| [[TableNote\\|Display]] |",
      `[[a${"b".repeat(99)}]]`,
      `[[a${"b".repeat(100)}]]`,
      "[[  ]]",
    ].join("\n"));
    expect(out).toEqual([
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
      { key: "roadmap", target: "Roadmap", isPath: false, kind: "wiki" },
      { key: "notes", target: "Notes", isPath: false, kind: "wiki" },
      { key: "diagram", target: "Diagram", isPath: false, kind: "wiki" },
      { key: "[nested]", target: "[Nested]", isPath: false, kind: "wiki" },
      { key: "tablenote", target: "TableNote", isPath: false, kind: "wiki" },
      { key: `a${"b".repeat(99)}`, target: `a${"b".repeat(99)}`, isPath: false, kind: "wiki" },
      { key: `a${"b".repeat(100)}`, target: `a${"b".repeat(100)}`, isPath: false, kind: "wiki" },
    ]);
  });

  test("lifts Bun's 100-byte wiki target limit for Turkish, Japanese, #section, and display text while hiding code spans", () => {
    const trName = `${"Ş".repeat(57)}`; // 57 chars, 114 UTF-8 bytes
    const jpName = "計".repeat(40); // 40 chars, 120 UTF-8 bytes
    const withSec = `${"ğ".repeat(55)}#section`;
    const withAlias = `${"ç".repeat(55)}|Shown`;
    const hiddenCode = `\`[[${"ö".repeat(60)}]]\``;
    const out = extractLinks([
      `[[${trName}]]`,
      `[[${jpName}]]`,
      `[[${withSec}]]`,
      `[[${withAlias}]]`,
      hiddenCode,
    ].join("\n"));
    expect(out).toEqual([
      { key: trName.toLocaleLowerCase("tr"), target: trName, isPath: false, kind: "wiki" },
      { key: jpName, target: jpName, isPath: false, kind: "wiki" },
      { key: "ğ".repeat(55), target: "ğ".repeat(55), isPath: false, kind: "wiki" },
      { key: "ç".repeat(55), target: "ç".repeat(55), isPath: false, kind: "wiki" },
    ]);
  });

  test("handles colons in wiki-links, Markdown escaping, reference links, shortcut/case refs, and HTML entities", () => {
    const md = [
      "[[Re: budget]]",
      "[[Meeting: Monday]]",
      "[[mailto:hi@example.com]]",
      "[[https://example.com/a]]",
      "[Escaped](Notes\\(1\\).md)",
      "[Backslash](a\\.b\\-c.md)",
      "[EscapedHash](C\\#.md)",
      "[Entity](R&amp;D.md)",
      "[Ref][target]",
      "[short]",
      "[X][CASE]",
      "",
      "[target]: Target.md",
      "[short]: Short.md",
      "[case]: Case.md",
    ].join("\n");
    expect(extractLinks(md)).toEqual([
      { key: "re: budget", target: "Re: budget", isPath: false, kind: "wiki" },
      { key: "meeting: monday", target: "Meeting: Monday", isPath: false, kind: "wiki" },
      { key: "notes(1).md", target: "Notes(1).md", isPath: false, kind: "markdown" },
      { key: "a.b-c.md", target: "a.b-c.md", isPath: false, kind: "markdown" },
      // Bun undoes `\#` before emitting `href`, so `#` starts a fragment (use `%23` for literal `#`).
      { key: "c", target: "C", isPath: false, kind: "markdown" },
      { key: "r&d.md", target: "R&D.md", isPath: false, kind: "markdown" },
      { key: "target.md", target: "Target.md", isPath: false, kind: "markdown" },
      { key: "short.md", target: "Short.md", isPath: false, kind: "markdown" },
      { key: "case.md", target: "Case.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("decodes Markdown percent-encoding per segment, cuts at ?, and rejects bad UTF-8, decoded /, control chars, and empty steps", () => {
    const md = [
      "[Ozet](%C3%96zet.md)",
      "[CSharp](C%23%20notes.md)",
      "[Query](Spec.md?view=raw)",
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
    expect(extractLinks(md)).toEqual([
      { key: "özet.md", target: "Özet.md", isPath: false, kind: "markdown" },
      { key: "c# notes.md", target: "C# notes.md", isPath: false, kind: "markdown" },
      { key: "spec.md", target: "Spec.md", isPath: false, kind: "markdown" },
      { key: "a?b.md", target: "A?B.md", isPath: false, kind: "markdown" },
      { key: "a|b.md", target: "A|B.md", isPath: false, kind: "markdown" },
      { key: "a\\_b.md", target: "a\\_b.md", isPath: false, kind: "markdown" },
      { key: "my bad%zz.md", target: "My bad%ZZ.md", isPath: false, kind: "markdown" },
      { key: "/notes/plan.md", target: "/notes/Plan.md", isPath: true, kind: "markdown" },
    ]);
  });

  test("rejects trailing junk after destinations and accepts valid quoted/parenthesized/wrapped titles", () => {
    const rejected = [
      "[plan](My Plan.md)",
      "[note](see Plan later)",
      "[a](Plan.md title)",
      "[a](<b.md> junk)",
      '[a](Plan.md "t" extra)',
      "[a](Plan.md (bad(title)))",
      '[a](Plan.md\n\n"after blank")',
    ].join("\n\n");
    expect(extractLinks(rejected)).toEqual([]);

    const accepted = [
      '[DQuote](Guide.md "Optional title")',
      "[SQuote](Spec.md 'Single title')",
      "[ParenTitle](Notes.md (Paren title))",
      '[AngleTitle](<../folder/A B.md> "With title")',
      '[WrappedTitle](Wrap.md\n"Title on next line")',
      "[WrappedDest](\nNextLine.md\n)",
      '[EmptyAngle](<> "t")',
    ].join("\n\n");
    expect(extractLinks(accepted)).toEqual([
      { key: "guide.md", target: "Guide.md", isPath: false, kind: "markdown" },
      { key: "spec.md", target: "Spec.md", isPath: false, kind: "markdown" },
      { key: "notes.md", target: "Notes.md", isPath: false, kind: "markdown" },
      { key: "../folder/a b.md", target: "../folder/A B.md", isPath: true, kind: "markdown" },
      { key: "wrap.md", target: "Wrap.md", isPath: false, kind: "markdown" },
      { key: "nextline.md", target: "NextLine.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("handles container blocks: fence inside list item, wrapped link in quote, lone backticks in numbered items", () => {
    expect(extractLinks("- ```\n  [a](A.md)\n  ```\n\nAfter [r](Real.md)")).toEqual([
      { key: "real.md", target: "Real.md", isPath: false, kind: "markdown" },
    ]);
    expect(extractLinks("> see [the long\n> label](A.md) here")).toEqual([
      { key: "a.md", target: "A.md", isPath: false, kind: "markdown" },
    ]);
    expect(extractLinks("1. the ` key [a](A.md)\n2. the ` key [b](B.md)")).toEqual([
      { key: "a.md", target: "A.md", isPath: false, kind: "markdown" },
      { key: "b.md", target: "B.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("keeps both links when wiki-link sits inside Markdown label, skips indented code, counts HTML comments/tags as text, ignores raw HTML links", () => {
    expect(extractLinks("[see [[Plan]] here](x.md)")).toEqual([
      { key: "x.md", target: "x.md", isPath: false, kind: "markdown" },
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
    ]);
    expect(extractLinks("    [[IndentedWiki]] and [I](indented.md)")).toEqual([]);
    expect(extractLinks("<!-- hidden [[CommentWiki]] and [C](comment.md) -->")).toEqual([
      { key: "commentwiki", target: "CommentWiki", isPath: false, kind: "wiki" },
      { key: "comment.md", target: "comment.md", isPath: false, kind: "markdown" },
    ]);
    expect(extractLinks('<a href="evil.md">fake</a> <x-wikilink data-target="Fake">Fake</x-wikilink> [Good](Good.md)')).toEqual([
      { key: "good.md", target: "Good.md", isPath: false, kind: "markdown" },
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
      "[Here](.)",
      "[Up](..)",
      "[Keep](Real.md)",
    ].join("\n");
    expect(extractLinks(md)).toEqual([
      { key: ".", target: ".", isPath: true, kind: "markdown" },
      { key: "..", target: "..", isPath: true, kind: "markdown" },
      { key: "real.md", target: "Real.md", isPath: false, kind: "markdown" },
    ]);
    expect(normalizeLinkTarget("bad\uD800pair", "wiki")).toBeNull();
    expect(normalizeLinkTarget("bad\uDC00pair", "markdown")).toBeNull();
    expect(extractLinks("[[\uD800]] [[\uDC00]] [a](a\uD800b.md)")).toEqual([]);
  });

  test("skips fenced code blocks and inline code spans, including backslash before closing backtick", () => {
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
      "a \\\n```\n[c](e.md)\n```",
      "# [wrapped\nlabel](w.md)",
    ].join("\n");
    expect(extractLinks(md)).toEqual([
      { key: "plan.md", target: "Plan.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("folds Unicode and Turkish I/ı/İ/i identically, guards combining-mark NFC (3,000 marks), and caps unique links at 500", () => {
    expect(extractLinks("[[ISTANBUL]] [[İstanbul]] [[istanbul]] [[ıstanbul]] [[CAFÉ]] [[café]]")).toEqual([
      { key: "istanbul", target: "ISTANBUL", isPath: false, kind: "wiki" },
      { key: "café", target: "CAFÉ", isPath: false, kind: "wiki" },
    ]);
    expect(normalizeLinkTarget("a".repeat(256), "wiki")).toBeNull();
    expect(normalizeLinkTarget("é".repeat(128), "wiki")).toBeNull();
    expect(normalizeLinkTarget("b".repeat(255), "wiki")?.key).toBe("b".repeat(255));

    const marks = `[a](a${"\u0301".repeat(3_000)}.md)`;
    const t0 = performance.now();
    expect(extractLinks(marks)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(100);

    const many = Array.from({ length: 540 }, (_, i) => `[[Note ${i}]]`).join(" ");
    const out = extractLinks(many);
    expect(out).toHaveLength(500);
    expect(out[0]?.key).toBe("note 0");
    expect(out[499]?.key).toBe("note 499");
  });

  test("skips top-of-file YAML frontmatter, preserves BOM without frontmatter, and treats unclosed --- as text unless truncated", () => {
    const fmDash = '---\nqueries:\n  - "[[InsideFm]]"\n---\n\nSee [[Body]] and [Doc](My%20Note.md) and [[100%20Note]].\n';
    expect(extractLinks(fmDash)).toEqual([
      { key: "body", target: "Body", isPath: false, kind: "wiki" },
      { key: "my note.md", target: "My Note.md", isPath: false, kind: "markdown" },
      { key: "100%20note", target: "100%20Note", isPath: false, kind: "wiki" },
    ]);
    expect(extractLinks('\uFEFF---\r\nrelated: "[Ignored](ignored.md)"\r\n...\r\n[[Real]].\r\n')).toEqual([
      { key: "real", target: "Real", isPath: false, kind: "wiki" },
    ]);
    expect(extractLinks("\uFEFF[[BomNote]]")).toEqual([
      { key: "bomnote", target: "BomNote", isPath: false, kind: "wiki" },
    ]);
    expect(extractLinks("---\n[[Ordinary]]\n")).toEqual([
      { key: "ordinary", target: "Ordinary", isPath: false, kind: "wiki" },
    ]);
    expect(extractLinks("---\n[[Ordinary]]\n", { truncated: true })).toEqual([]);
  });

  test("guards escaped-backtick runs (>1,000), preserves normal backslashes, breaks >4 KiB defs, footnotes, [-dests, and keeps following refs", () => {
    // 101 lines of `C:\dirN\` keeps every real link and keeps secrets inside code spans.
    const paths = Array.from({ length: 101 }, (_, i) => `Path \`C:\\dir${i}\\\` see [p](Plan${i}.md)`).join("\n");
    expect(extractLinks(paths)).toHaveLength(101);
    const secrets = Array.from({ length: 101 }, (_, i) => `Use \`\\\` and \`[[Secret${i}]]\` here.`).join("\n");
    expect(extractLinks(secrets)).toEqual([]);

    // 101 `\`` sequences are below the 1,000 threshold (fails if guard 1 were always on or at 3).
    expect(extractLinks(`${"\\``".repeat(101)} [[BelowThreshold]]`)).toEqual([
      { key: "belowthreshold", target: "BelowThreshold", isPath: false, kind: "wiki" },
    ]);

    // Above 1,000 `\`` sequences stays fast and finds trailing link.
    const btAttack = "\\``".repeat(22_000) + " [[StillFound]]";
    const t0 = performance.now();
    expect(extractLinks(btAttack)).toEqual([{ key: "stillfound", target: "StillFound", isPath: false, kind: "wiki" }]);
    expect(performance.now() - t0).toBeLessThan(150);

    // 100-byte ref def still works (fails if REF_DEF_MAX_LEN were 40).
    const ref100 = `[r]: ${"a".repeat(90)}.md\n[x][r]`;
    expect(extractLinks(ref100)).toEqual([{ key: `${"a".repeat(90)}.md`, target: `${"a".repeat(90)}.md`, isPath: false, kind: "markdown" }]);

    // Long definition followed immediately by a valid ref def keeps the second ref def.
    const longBeforeRef = `[image1]: <data:image/png;base64,${"A".repeat(5_000)}>\n[r]: Target.md\n[x][r]`;
    expect(extractLinks(longBeforeRef)).toEqual([{ key: "target.md", target: "Target.md", isPath: false, kind: "markdown" }]);

    // Overlong definitions inside quotes/lists, wrapped labels, and multi-line (>2 line) titles.
    expect(extractLinks(`> [r]: ${"a".repeat(5_000)}\n> [x][r] [[QOk]]`)).toEqual([{ key: "qok", target: "QOk", isPath: false, kind: "wiki" }]);
    expect(extractLinks(`- [r]: ${"a".repeat(5_000)}\n  [x][r] [[LOk]]`)).toEqual([{ key: "lok", target: "LOk", isPath: false, kind: "wiki" }]);
    expect(extractLinks(`1. [r]: ${"a".repeat(5_000)}\n   [x][r] [[NOk]]`)).toEqual([{ key: "nok", target: "NOk", isPath: false, kind: "wiki" }]);
    expect(extractLinks(`[part1\npart2]: ${"a".repeat(5_000)}\n[x][part1 part2] [[WOk]]`)).toEqual([{ key: "wok", target: "WOk", isPath: false, kind: "wiki" }]);
    expect(extractLinks(`[r]: Target.md\n"line1\nline2\n${"t".repeat(5_000)}"\n[x][r] [[TOk]]`)).toEqual([{ key: "tok", target: "TOk", isPath: false, kind: "wiki" }]);

    // Footnotes and `[`-prefixed destinations become ordinary text; multiline footnotes stay intact.
    expect(extractLinks("[^1]: [[Plan]]")).toEqual([{ key: "plan", target: "Plan", isPath: false, kind: "wiki" }]);
    expect(extractLinks("[^1]: [p](Plan.md)")).toEqual([{ key: "plan.md", target: "Plan.md", isPath: false, kind: "markdown" }]);
    expect(extractLinks("[^1]: see [the long\nlabel](A.md) here")).toEqual([{ key: "a.md", target: "A.md", isPath: false, kind: "markdown" }]);
    expect(extractLinks("[^1]: First line\n    continued [[Plan]]")).toEqual([{ key: "plan", target: "Plan", isPath: false, kind: "wiki" }]);
    expect(extractLinks("[^1]: run `a\n[[X]]` now [[Y]]")).toEqual([{ key: "y", target: "Y", isPath: false, kind: "wiki" }]);
    expect(extractLinks("[Decision]: [[Plan]]\n[r]: Target.md\n[x][r]")).toEqual([
      { key: "plan", target: "Plan", isPath: false, kind: "wiki" },
      { key: "target.md", target: "Target.md", isPath: false, kind: "markdown" },
    ]);

    // Guard unit checks so disabling table guard or lowering guard 1 threshold fails loudly.
    const pairs101 = `${"\\``".repeat(101)} [[BelowThreshold]]`;
    expect(guardMarkdownInput(pairs101).text).toBe(pairs101);
    expect(guardMarkdownInput("| a | b |\n| --- | --- |\n| c | d |\n").tables).toBe(true);
  });

  test("handles hostile U+E000 runs, restores wiki tokens inside Markdown destinations, and ignores unclosed [[ with later pipe", () => {
    const u = "Ü".repeat(60);
    const hostile = `${"\uE000".repeat(60_000)}W [[${u}]]`;
    const t0 = performance.now();
    expect(extractLinks(hostile)).toEqual([{ key: u.toLowerCase(), target: u, isPath: false, kind: "wiki" }]);
    expect(performance.now() - t0).toBeLessThan(150);

    // Token inside a Markdown destination restores original text instead of leaking `\uE000`.
    const mdTok = extractLinks(`[a](<[[${u}]].md>)`);
    expect(mdTok).toEqual([{ key: `[[${u.toLowerCase()}]].md`, target: `[[${u}]].md`, isPath: false, kind: "markdown" }]);
    expect(mdTok[0]!.key.includes("\uE000")).toBe(false);

    // Unclosed `[[` followed by a distant `|` on the same line without `]]` does not swallow an earlier link.
    expect(extractLinks(`[a](A.md "see [[") ${"word ".repeat(20)}| b`)).toEqual([
      { key: "a.md", target: "A.md", isPath: false, kind: "markdown" },
    ]);
  });

  test("guards huge GFM tables (>200,000 cells) while still finding links inside cells", () => {
    const huge = `${"|a".repeat(128)}\n${"|:-:".repeat(128)}\n${"a\n".repeat(2_000)}| [Inside](Cell.md) | [[CellWiki]] |\n`;
    expect(guardMarkdownInput(huge).tables).toBe(false);
    const t0 = performance.now();
    const out = extractLinks(huge);
    expect(performance.now() - t0).toBeLessThan(250);
    expect(out).toEqual([
      { key: "cell.md", target: "Cell.md", isPath: false, kind: "markdown" },
      { key: "cellwiki", target: "CellWiki", isPath: false, kind: "wiki" },
    ]);
  });

  test("collapses consecutive blank/quote-blank lines and normalizes \\r line ends without changing links", () => {
    const deepShapes = [
      ["1. ", "\n"],
      ["1) ", "\n"],
      ["- 1. ", "\n"],
      ["> 1. ", ">\n"],
      ["+ ", "\r"],
    ];
    for (const [a, b] of deepShapes) {
      const s128 = a!.repeat(Math.floor(65_536 / a!.length)) + b!.repeat(Math.floor(65_536 / b!.length));
      const t0 = performance.now();
      extractLinks(s128);
      expect(performance.now() - t0).toBeLessThan(250);
    }

    expect(extractLinks("First line\rSee [[Carriage]]\r[M](CR.md)\r")).toEqual([
      { key: "carriage", target: "Carriage", isPath: false, kind: "wiki" },
      { key: "cr.md", target: "CR.md", isPath: false, kind: "markdown" },
    ]);

    const pairs: Array<[string, string]> = [
      ["See [[A]]\n\n[B](B.md)\n", "See [[A]]\n\n\n\n\t \n[B](B.md)\n"],
      ["> [[Q1]]\n>\n> [Q2](Q2.md)\n", "> [[Q1]]\n>\n> \n>\t\n> [Q2](Q2.md)\n"],
      ["1. [[One]]\n\n2. [Two](Two.md)\n", "1. [[One]]\n\n\n\n2. [Two](Two.md)\n"],
    ];
    for (const [compact, padded] of pairs) {
      expect(extractLinks(padded)).toEqual(extractLinks(compact));
    }
  });

  test("seeded repeated-unit and two-half time guard catches Bun parser regressions", () => {
    const tokens = ["[", "]", "[[", "]]", "(", ")", "<", ">", "`", "\\`", "\\", "!", "|", "a", " ", "\n", "\r", ">", "-", "1. ", ":", '"', "'"];
    const rng = mulberry32(0x9e3779b9);
    const tStart = performance.now();
    for (let trial = 0; trial < 120; trial++) {
      const k = 1 + Math.floor(rng() * 6);
      let unit = "";
      for (let j = 0; j < k; j++) unit += tokens[Math.floor(rng() * tokens.length)]!;
      const large = unit.repeat(Math.ceil(131_072 / Math.max(1, unit.length))).slice(0, 131_072);
      const t0 = performance.now();
      extractLinks(large);
      expect(performance.now() - t0).toBeLessThan(250);
    }
    for (let trial = 0; trial < 80; trial++) {
      const a = tokens[Math.floor(rng() * tokens.length)]! + tokens[Math.floor(rng() * tokens.length)]!;
      const b = tokens[Math.floor(rng() * tokens.length)]! + tokens[Math.floor(rng() * tokens.length)]!;
      const s128 = a.repeat(Math.ceil(65_536 / a.length)).slice(0, 65_536) + b.repeat(Math.ceil(65_536 / b.length)).slice(0, 65_536);
      const t0 = performance.now();
      extractLinks(s128);
      expect(performance.now() - t0).toBeLessThan(250);
    }
    expect(performance.now() - tStart).toBeLessThan(6_000);
  });

  test("handles a 1 MiB note with 500 links well under budget", () => {
    const links = Array.from({ length: 500 }, (_, i) => `[[Doc ${i}]]`).join(" ");
    const doc = `${links}\n\n${"word ".repeat(200_000)}`;
    expect(doc.length).toBeGreaterThan(1_000_000);
    const t0 = performance.now();
    const out = extractLinks(doc);
    expect(out).toHaveLength(500);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  PASSAGE_MAX_CP,
  PASSAGE_TEXT_BYTES_MAX,
  QUERIES_MAX_PER_ATOM,
  QUERIES_WORDS_BYTES_MAX,
  QUERIES_WORDS_MAX_PER_ATOM,
  contentHashesEqual,
  cutPassages,
  cutPassagesCounted,
  hashPassageBody,
  verifyPassageAtOffset,
  verifyPassageInCut,
} from "./passages";
import { parseMarkdownHeadings } from "./text";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function codePointLength(s: string): number {
  let count = 0;
  for (const _ of s) count++;
  return count;
}

function assertNoSplitSurrogates(s: string): void {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      expect(i + 1 < s.length).toBe(true);
      const next = s.charCodeAt(i + 1);
      expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(`orphan low surrogate at index ${i}`);
    }
  }
}

describe("cutPassagesCounted linear-time proofs", () => {
  test("strictly linear step count across 256 KiB adversarial inputs and 200k seeded fuzz", () => {
    // Allow generous constant factor since code points, trim, UTF-8, and newline scans each do O(N).
    const MAX_FACTOR = 24;
    const checkLinear = (label: string, input: string) => {
      const res = cutPassagesCounted(input, { maxBytes: input.length * 4 + 16 });
      expect([label, res.steps <= MAX_FACTOR * Math.max(1, input.length), res.steps, input.length]).toEqual([
        label,
        true,
        res.steps,
        input.length,
      ]);
      // Exact slice invariant on every emitted passage.
      for (const p of res.passages) {
        expect(res.boundedText.slice(p.startU16, p.endU16)).toBe(p.text);
        expect(codePointLength(p.text)).toBeLessThanOrEqual(PASSAGE_MAX_CP);
      }
    };

    checkLinear("unclosed-backtick-fences-256k", "```a\n".repeat(52_000));
    checkLinear("unclosed-tilde-fences-256k", "~~~py\n".repeat(44_000));
    checkLinear("unclosed-frontmatter-256k", "---\n" + "key: value\n".repeat(24_000));
    checkLinear("unclosed-link-bullets-256k", "- [[a](".repeat(36_000));
    checkLinear("atx-heading-storm-256k", "# ".repeat(128_000));
    checkLinear("single-giant-no-space-256k", "x".repeat(256_000));
    checkLinear("emoji-surrogate-256k", "😀".repeat(65_536));
    checkLinear("backtick-info-storm-256k", ("```" + "a".repeat(200) + "`\n").repeat(1_250));
    checkLinear("queries-comment-storm-256k", "---\nqueries:\n" + "  - \"unclosed\n".repeat(16_000) + "---\nBody.\n");
    checkLinear("hash-closing-storm-256k", "# " + "a ".repeat(100) + "#".repeat(256_000));

    const rng = mulberry32(0xcafe_babe);
    const alphabet = [
      "#", " ", "\t", "\n", "\r\n", "-", "*", "+", "1.", "`", "~~~",
      "[", "]", "(", ")", "<", ">", "'", "\"", ":", "a", "é", "😀", "…",
    ];
    let fuzz = "";
    while (fuzz.length < 200_000) fuzz += alphabet[Math.floor(rng() * alphabet.length)]!;
    checkLinear("seeded-fuzz-200k", fuzz);
  });
});

describe("Bun.markdown.render heading oracle", () => {
  test("agrees with Bun.markdown.render headings across 600 seeded Markdown notes", () => {
    const rng = mulberry32(0x51de_beef);
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
    const blocks = [
      "Alpha paragraph with some plain English words.",
      "Second paragraph discussing search and speed.",
      "```sh\n# comment inside code fence\necho hello\n```",
      "~~~\n## heading inside tilde fence\n~~~",
      "- [[Plan]]\n- [[Notes|My Notes]]",
      "- Item one has prose.\n- Item two has words.",
    ];
    const headingLevels = ["#", "##", "###", "####", "#####", "######"];
    const headingNames = ["Intro", "Setup", "Limits", "Pricing Notes", "FAQ"];

    let notesWithHeadings = 0;
    for (let t = 0; t < 600; t++) {
      const parts: string[] = [];
      if (rng() < 0.35) {
        parts.push("---\nqueries:\n  - how does it work\n  - what does it cost\n---");
      }
      const nParts = 1 + Math.floor(rng() * 8);
      for (let j = 0; j < nParts; j++) {
        if (rng() < 0.45) {
          parts.push(`${pick(headingLevels)} ${pick(headingNames)}`);
        } else {
          parts.push(pick(blocks));
        }
      }
      const doc = parts.join("\n\n");
      const cut = cutPassages(doc);

      // Extract headings from body using Bun.markdown.render as independent CommonMark oracle.
      const oracleHeadings: string[] = [];
      const body = doc.slice(cut.bodyStartU16);
      Bun.markdown.render(body, {
        heading(children) {
          oracleHeadings.push(children.trim());
          return "";
        },
      });

      // Collect unique headings emitted by our passages (excluding empty headings with no body).
      const ourHeadings = new Set<string>();
      for (const p of cut.passages) {
        if (p.heading !== "") ourHeadings.add(p.heading);
      }
      // Every heading that owns a kept passage must exist in the CommonMark oracle headings.
      for (const h of ourHeadings) {
        expect(oracleHeadings).toContain(h);
      }
      if (oracleHeadings.length > 0 && cut.passages.some(p => p.heading !== "")) {
        notesWithHeadings++;
      }
    }
    expect(notesWithHeadings).toBeGreaterThan(200);
  });
});

describe("cutPassages contract behavior (SM2c, SM4, SM6, SM7)", () => {
  test("SM4: extracts frontmatter queries:, supports quoting/comments/BOM/CRLF, caps at 24, and strips from passages", () => {
    const items = Array.from({ length: 30 }, (_, i) =>
      i === 0
        ? `  - plain question ${i} # trailing comment`
        : i === 1
          ? `  - 'single ''quoted'' ${i}'`
          : i === 2
            ? `  - "double \\"quoted\\" ${i}"`
            : `  - question ${i}`,
    );
    const md = `\uFEFF---\r\ntitle: Demo\r\nqueries:\r\n  # comment inside list\r\n\r\n${items.join("\r\n")}\r\nother: value\r\n---\r\n\r\n# Overview\r\nBody text here.\r\n`;
    const cut = cutPassages(md);
    expect(cut.truncated).toBe(false);
    expect(cut.questions.length).toBe(QUERIES_MAX_PER_ATOM);
    expect(cut.questions[0]!.text).toBe("plain question 0");
    expect(cut.questions[1]!.text).toBe("single 'quoted' 1");
    expect(cut.questions[2]!.text).toBe('double "quoted" 2');
    expect(cut.questions[23]!.text).toBe("question 23");
    // Frontmatter `queries:` never leaks into returned passages.
    expect(cut.passages.length).toBe(1);
    expect(cut.passages[0]!.heading).toBe("Overview");
    expect(cut.passages[0]!.text).toBe("Body text here.");
    expect(cut.passages[0]!.text).not.toContain("plain question");
  });

  test("SM4: unclosed frontmatter returns empty when truncated, treats as body when not truncated", () => {
    const unclosed = "---\n# not a heading\nkey: value\n";
    const asTruncated = cutPassages(unclosed, { maxBytes: unclosed.length - 1 });
    expect(asTruncated.truncated).toBe(true);
    expect(asTruncated.questions).toEqual([]);
    expect(asTruncated.passages).toEqual([]);

    const asWhole = cutPassages(unclosed);
    expect(asWhole.truncated).toBe(false);
    expect(asWhole.bodyStartU16).toBe(0);
    expect(asWhole.passages.length).toBe(2);
    expect(asWhole.passages[0]!.heading).toBe("");
    expect(asWhole.passages[0]!.text).toBe("---");
    expect(asWhole.passages[1]!.heading).toBe("not a heading");
    expect(asWhole.passages[1]!.text).toBe("key: value");
  });

  test("SM4: deduplicates frontmatter queries: while preserving order and capping at 24", () => {
    const lines = [
      "---",
      "queries:",
      "  - first question",
      "  - second question",
      "  - # comment-only item",
      "  - first question",
      "  - 'second question'",
      ...Array.from({ length: 30 }, (_, i) => `  - unique ${i}`),
      "---",
      "",
      "Body text.",
    ];
    const cut = cutPassages(lines.join("\n"));
    expect(cut.questions.length).toBe(QUERIES_MAX_PER_ATOM);
    expect(cut.questions.slice(0, 4).map(q => q.text)).toEqual([
      "first question",
      "second question",
      "unique 0",
      "unique 1",
    ]);
  });

  test("SM4: BOM without frontmatter and heading parity with parseMarkdownHeadings", () => {
    const bomDoc = "\uFEFF# Title\n\nBody text.";
    const bomCut = cutPassages(bomDoc);
    expect(bomCut.bodyStartU16).toBe(1);
    expect(bomCut.passages.length).toBe(1);
    expect(bomCut.passages[0]!.heading).toBe("Title");
    expect(bomCut.passages[0]!.text).toBe("Body text.");
    expect(parseMarkdownHeadings(bomDoc).map(h => h.text)).toEqual(["Title"]);

    const cases: { md: string; maxBytes?: number }[] = [
      { md: "\uFEFF# Heading\tOne\r\n\r\nParagraph.\r\n" },
      { md: "# Title ###\n\nText.\n\n## Sub\t\tName ##\n\nMore." },
      { md: "```\n# not a heading\n```\n\n## Real\n\nOk." },
      { md: "~~~\n# also not a heading\n~~~\n\n### Real Three\n\nOk." },
      { md: "---\n# yaml comment\n", maxBytes: 12 },
      { md: "\uFEFF---\n# unclosed non-truncated\nkey: val\n" },
    ];
    for (const c of cases) {
      const cut = cutPassages(c.md, c.maxBytes !== undefined ? { maxBytes: c.maxBytes } : undefined);
      const expectedHeadings = parseMarkdownHeadings(cut.boundedText, { truncated: cut.truncated }).map(h => h.text);
      for (const p of cut.passages) {
        if (p.heading !== "") expect(expectedHeadings).toContain(p.heading);
      }
      if (cut.passages.length > 0 && c.md.includes("Real Three")) {
        expect(cut.passages.map(p => p.heading)).toEqual(["", "Real Three"]);
      }
    }
  });

  test("SM4: skips bullet lists of links alone and keeps prose bullet lists", () => {
    const md = [
      "# Related",
      "- [[Design Doc]]",
      "- [[Spec|Read the Spec]]",
      "- [Roadmap](https://example.com/roadmap)",
      "- <https://example.com/autolink>",
      "- `docs/notes.md`",
      "",
      "# Steps",
      "- First install [[App]] on your machine.",
      "- Second run the check.",
      "",
      "# Astral",
      "- [[Link]] \u{20000}",
    ].join("\n");
    const cut = cutPassages(md);
    expect(cut.passages.length).toBe(2);
    expect(cut.passages[0]!.heading).toBe("Steps");
    expect(cut.passages[0]!.text).toContain("First install");
    expect(cut.passages[1]!.heading).toBe("Astral");
    expect(cut.passages[1]!.text).toBe("- [[Link]] \u{20000}");

    // A link-only bullet list sandwiched between two prose paragraphs must not be swallowed into a merged passage.
    const sandwiched = [
      "# Notes",
      "",
      "First paragraph.",
      "",
      "- [[Link One]]",
      "- [[Link Two]]",
      "",
      "Second paragraph.",
    ].join("\n");
    const sandCut = cutPassages(sandwiched);
    expect(sandCut.passages.map(p => p.text)).toEqual(["First paragraph.", "Second paragraph."]);
    for (const p of sandCut.passages) {
      expect(p.heading).toBe("Notes");
      expect(sandCut.boundedText.slice(p.startU16, p.endU16)).toBe(p.text);
    }
  });

  test("SM2c: packs consecutive paragraphs up to 1,500 cp, splits oversized blocks without splitting surrogates", () => {
    const p1 = "Alpha sentence. ".repeat(40).trim();
    const p2 = "Beta sentence. ".repeat(40).trim();
    const p3 = "Gamma sentence. ".repeat(40).trim();
    const md = `# Sec\n\n${p1}\n\n${p2}\n\n${p3}`;
    const cut = cutPassages(md);
    expect(cut.passages.length).toBeGreaterThanOrEqual(2);
    for (const p of cut.passages) {
      expect(cut.boundedText.slice(p.startU16, p.endU16)).toBe(p.text);
      expect(codePointLength(p.text)).toBeLessThanOrEqual(PASSAGE_MAX_CP);
      expect(p.heading).toBe("Sec");
      expect(p.headingU16).toBe(0);
      assertNoSplitSurrogates(p.text);
    }

    // Oversized emoji paragraph splits cleanly at <= 1,500 code points with valid UTF-16 pairs.
    const emojiWall = "😀".repeat(3_200);
    const eCut = cutPassages(emojiWall);
    expect(eCut.passages.length).toBe(3);
    for (const p of eCut.passages) {
      expect(codePointLength(p.text)).toBeLessThanOrEqual(PASSAGE_MAX_CP);
      assertNoSplitSurrogates(p.text);
      expect(eCut.boundedText.slice(p.startU16, p.endU16)).toBe(p.text);
    }
    expect(codePointLength(eCut.passages.map(p => p.text).join(""))).toBe(3_200);
  });

  test("SM6: contentHash ignores title/heading and verifyPassageAtOffset supports fast path, shifted fallback, and stale drop", () => {
    const body = "Unique passage body describing offline verification.";
    const v1 = cutPassages(`# Old Title\n\n${body}\n`);
    const v2 = cutPassages(`# Renamed Title\n\n${body}\n`);
    expect(contentHashesEqual(v1.passages[0]!.contentHash, v2.passages[0]!.contentHash)).toBe(true);
    expect(contentHashesEqual(hashPassageBody(body), v1.passages[0]!.contentHash)).toBe(true);

    // Fast path at stored offset.
    const hit1 = verifyPassageAtOffset(`# Old Title\n\n${body}\n`, v1.passages[0]!.startU16, v1.passages[0]!.endU16, v1.passages[0]!.contentHash);
    expect(hit1?.text).toBe(body);

    // Shifted offset under a separate section still resolves via fallback hash match.
    const shifted = `# Intro\n\nAdded intro paragraph.\n\n# New Title\n\n${body}\n`;
    const hit2 = verifyPassageAtOffset(shifted, v1.passages[0]!.startU16, v1.passages[0]!.endU16, v1.passages[0]!.contentHash);
    expect(hit2?.text).toBe(body);
    expect(hit2?.heading).toBe("New Title");

    // Duplicate paragraphs under different headings: stored offsets select the exact second occurrence.
    const dupDoc = `# First\n\n${body}\n\n# Second\n\n${body}\n`;
    const dupCut = cutPassages(dupDoc);
    expect(dupCut.passages.length).toBe(2);
    const second = dupCut.passages[1]!;
    const picked = verifyPassageInCut(dupCut, second.startU16, second.endU16, second.contentHash);
    expect(picked?.heading).toBe("Second");
    expect(picked?.startU16).toBe(second.startU16);

    // Passage moved into closed YAML frontmatter is no longer a live passage and returns null.
    const inFrontmatter = `---\nqueries:\n  - ${body}\n---\n\n# Empty\n\nOther text.\n`;
    expect(verifyPassageAtOffset(inFrontmatter, v1.passages[0]!.startU16, v1.passages[0]!.endU16, v1.passages[0]!.contentHash)).toBeNull();

    // Non-32-byte hashes are rejected immediately.
    expect(verifyPassageInCut(dupCut, second.startU16, second.endU16, new Uint8Array(31))).toBeNull();
    expect(verifyPassageInCut(dupCut, second.startU16, second.endU16, new Uint8Array(33))).toBeNull();

    // Edited body returns null (stale vector row must be dropped).
    const edited = `# New Title\n\nCompletely different passage body.\n`;
    expect(verifyPassageAtOffset(edited, v1.passages[0]!.startU16, v1.passages[0]!.endU16, v1.passages[0]!.contentHash)).toBeNull();
  });

  test("SM7: 64 KiB UTF-8 ceiling cuts cleanly at a 4-byte emoji boundary", () => {
    const prefix = "a".repeat(PASSAGE_TEXT_BYTES_MAX - 2);
    const input = `${prefix}😀tail`;
    const cut = cutPassages(input, { markdown: false });
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.boundedText, "utf8")).toBe(PASSAGE_TEXT_BYTES_MAX - 2);
    assertNoSplitSurrogates(cut.boundedText);
  });

  test("sanity: cuts real contract doc the-meaning-and-relations.md cleanly", () => {
    const path = resolve(import.meta.dir, "..", "..", ".justai", "expert", "contract", "the-meaning-and-relations.md");
    const raw = readFileSync(path, "utf8");
    const cut = cutPassages(raw);
    expect(cut.questions.length).toBeGreaterThan(0);
    expect(cut.questions.length).toBeLessThanOrEqual(QUERIES_MAX_PER_ATOM);
    expect(cut.passages.length).toBeGreaterThan(0);
    for (const p of cut.passages) {
      expect(cut.boundedText.slice(p.startU16, p.endU16)).toBe(p.text);
      expect(codePointLength(p.text)).toBeLessThanOrEqual(PASSAGE_MAX_CP);
    }
  });

  test("SM15: preserves listed order (first 24 of 60), supports 256 words cap, prefix byte cutoff, and hashQuestions: false", () => {
    const lines = Array.from({ length: 260 }, (_, i) => `  - "door_${String(i + 1).padStart(3, "0")}"`);
    const md = `---\nqueries:\n${lines.join("\n")}\n---\n\n# Body\n\nPlain text.\n`;

    // Meaning cap: strictly first 24 in listed order.
    const meaningCut = cutPassages(md);
    expect(meaningCut.questions.length).toBe(QUERIES_MAX_PER_ATOM);
    expect(meaningCut.questions[0]!.text).toBe("door_001");
    expect(meaningCut.questions[23]!.text).toBe("door_024");

    // Words cap: first 256 in listed order, hash skipped when hashQuestions: false.
    const wordsCut = cutPassages(md, {
      maxQueries: QUERIES_WORDS_MAX_PER_ATOM,
      maxQueryBytes: QUERIES_WORDS_BYTES_MAX,
      hashQuestions: false,
    });
    expect(wordsCut.questions.length).toBe(256);
    expect(wordsCut.questions[199]!.text).toBe("door_200");
    expect(wordsCut.questions[255]!.text).toBe("door_256");
    expect(wordsCut.questions.every(q => q.contentHash.byteLength === 0)).toBe(true);

    // Byte ceiling stops at first entry that would exceed (never skips ahead to a smaller later entry).
    const cappedMd = `---\nqueries:\n  - "alpha"\n  - "${"b".repeat(20)}"\n  - "tiny"\n---\n\n# Body\n\nOk.\n`;
    const byteCut = cutPassages(cappedMd, { maxQueries: 256, maxQueryBytes: 10, hashQuestions: false });
    expect(byteCut.questions.map(q => q.text)).toEqual(["alpha"]);
  });
});

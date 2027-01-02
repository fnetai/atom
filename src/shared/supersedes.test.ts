// GR10: unit tests for shared `src/shared/supersedes.ts` normalization and extraction.

import { describe, expect, test } from "bun:test";
import {
  extractSupersedesTargets,
  parseSupersedesTarget,
  sameSupersedesTargets,
  SUPERSEDES_MAX_PER_ATOM,
  supersedesDisplayText,
  supersedesKeyOf,
} from "./supersedes";

describe("GR10 shared supersedes target normalizer", () => {
  test("accepts plain titles, trimmed whitespace, Turkish folding, and relative paths", () => {
    expect(parseSupersedesTarget("First idea for heating")).toEqual({
      key: "first idea for heating",
      target: "First idea for heating",
      isPath: false,
    });
    expect(parseSupersedesTarget("  İstanbul Planı  ")).toEqual({
      key: "istanbul plani",
      target: "İstanbul Planı",
      isPath: false,
    });
    expect(parseSupersedesTarget("old/Plan.md")).toEqual({
      key: "old/plan.md",
      target: "old/Plan.md",
      isPath: true,
    });
    expect(supersedesKeyOf("First idea for heating")).toBe("first idea for heating");
    expect(parseSupersedesTarget("/notes/Old.md")).toEqual({
      key: "/notes/old.md",
      target: "/notes/Old.md",
      isPath: true,
    });
  });

  test("strips Obsidian-style wholly wrapped [[...]] targets using the wiki-link rule", () => {
    expect(parseSupersedesTarget("[[First idea for heating]]")).toEqual({
      key: "first idea for heating",
      target: "First idea for heating",
      isPath: false,
    });
    expect(parseSupersedesTarget("  [[Target|Shown text]]  ")).toEqual({
      key: "target",
      target: "Target",
      isPath: false,
    });
    expect(parseSupersedesTarget("[[Target\\|Shown]]")).toEqual({
      key: "target",
      target: "Target",
      isPath: false,
    });
    expect(parseSupersedesTarget("[[Plan#Goals]]")).toEqual({
      key: "plan",
      target: "Plan",
      isPath: false,
    });
    expect(parseSupersedesTarget("[[dir/Title|Shown]]")).toEqual({
      key: "dir/title",
      target: "dir/Title",
      isPath: true,
    });
    expect(supersedesKeyOf("[[İstanbul Planı|Eski]]")).toBe("istanbul plani");
    // Only wholly wrapped values are unwrapped; partial brackets stay literal.
    expect(parseSupersedesTarget("[[A]] and [[B]]")?.target).toBe("[[A]] and [[B]]");
  });

  test("supersedesDisplayText unwraps wholly wrapped resolved values to match inline wiki-link text", () => {
    expect(supersedesDisplayText("[[Old heater notes]]")).toBe("Old heater notes");
    expect(supersedesDisplayText("  [[Target|Shown text]]  ")).toBe("Shown text");
    expect(supersedesDisplayText("[[Target\\|Shown]]")).toBe("Shown");
    expect(supersedesDisplayText("[[Plan#Goals]]")).toBe("Plan#Goals");
    expect(supersedesDisplayText("[[Plan#Goals|Goals]]")).toBe("Goals");
    expect(supersedesDisplayText("[[Target|]]")).toBe("Target");
    expect(supersedesDisplayText("[[Target|   ]]")).toBe("Target");
    expect(supersedesDisplayText("Plain title")).toBe("Plain title");
    expect(supersedesDisplayText("[[A]] and [[B]]")).toBe("[[A]] and [[B]]");
    expect(supersedesDisplayText("[[#heading]]")).toBe("[[#heading]]");
  });

  test("rejects empty, invalid, control, scheme, empty-step, lone-surrogate, and over-255B values", () => {
    for (const bad of [
      null,
      undefined,
      42,
      "",
      "   ",
      "[[ ]]",
      "[[]]",
      "[[#heading]]",
      "[[//example.com]]",
      "[[https://example.com]]",
      "[[mailto:a@b.c]]",
      "https://example.com",
      "mailto:a@b.c",
      "[[#frag|shown]]",
      "a//b",
      "plans/",
      "/",
      "line\nbreak",
      "tab\there",
      "nul\u0000byte",
      "\uD800lone",
      "a".repeat(256),
      "ş".repeat(128),
      "x".repeat(4097),
    ]) {
      expect(supersedesKeyOf(bad)).toBeNull();
    }
    expect(supersedesKeyOf("a".repeat(255))).toBe("a".repeat(255));
  });

  test("extractSupersedesTargets accepts string or array, skips non-strings, deduplicates, and caps at 32", () => {
    expect(extractSupersedesTargets({ fields: { supersedes: "[[Old Plan]]" } })).toEqual([
      { key: "old plan", target: "Old Plan", isPath: false },
    ]);
    // Bare unquoted YAML `[[...]]` parses as nested arrays (`[["X"]]` whole, `[[["X"]]]` list item).
    expect(extractSupersedesTargets({ fields: { supersedes: [["Old plan"]] } })).toEqual([
      { key: "old plan", target: "Old plan", isPath: false },
    ]);
    expect(extractSupersedesTargets({ fields: { supersedes: [["Target|Shown"]] } })).toEqual([
      { key: "target", target: "Target", isPath: false },
    ]);
    expect(extractSupersedesTargets({ fields: { supersedes: [["Plan#Goals"]] } })).toEqual([
      { key: "plan", target: "Plan", isPath: false },
    ]);
    expect(extractSupersedesTargets({ fields: { supersedes: [[["Old plan"]]] } })).toEqual([
      { key: "old plan", target: "Old plan", isPath: false },
    ]);
    expect(extractSupersedesTargets({ fields: { supersedes: [[["Old plan"]], "Plain Note"] } })).toEqual([
      { key: "old plan", target: "Old plan", isPath: false },
      { key: "plain note", target: "Plain Note", isPath: false },
    ]);
    expect(
      extractSupersedesTargets({
        fields: {
          supersedes: [
            [["A", "b"]],
            [[{"Plan": "one"}]],
            [[["Deep"]]],
            [["A"], ["B"]],
          ],
        },
      }),
    ).toEqual([]);
    expect(extractSupersedesTargets({ fields: { supersedes: [["A", "b"]] } })).toEqual([]);
    expect(extractSupersedesTargets({ fields: { supersedes: [[{"Plan": "one"}]] } })).toEqual([]);
    expect(extractSupersedesTargets({ fields: { supersedes: [[[["Deep"]]]] } })).toEqual([]);
    expect(extractSupersedesTargets({ fields: { supersedes: [["A"], ["B"]] } })).toEqual([]);

    // Bare safe integer YAML wiki-links: accepted when the frontmatter head holds the number written the same way.
    expect(extractSupersedesTargets({ text: "---\nsupersedes: [[2026]]\n---\n", fields: { supersedes: [[2026]] } })).toEqual([
      { key: "2026", target: "2026", isPath: false },
    ]);
    expect(extractSupersedesTargets({ text: "---\nsupersedes: [[0]]\n---\n", fields: { supersedes: [[0]] } })).toEqual([
      { key: "0", target: "0", isPath: false },
    ]);
    expect(extractSupersedesTargets({ text: "---\nsupersedes: [[-42]]\n---\n", fields: { supersedes: [[-42]] } })).toEqual([
      { key: "-42", target: "-42", isPath: false },
    ]);
    expect(extractSupersedesTargets({ text: "---\nsupersedes: [[2026]] # year\n---\n", fields: { supersedes: [[2026]] } })).toEqual([
      { key: "2026", target: "2026", isPath: false },
    ]);
    expect(
      extractSupersedesTargets({
        text: "---\nsupersedes:\n  - [[2026]]\n---\n",
        fields: { supersedes: [[[2026]]] },
      }),
    ).toEqual([{ key: "2026", target: "2026", isPath: false }]);
    expect(
      extractSupersedesTargets({
        text: "---\nsupersedes:\n  - [[2026]]\n  - [[Old plan]]\n  - Plain Note\n---\n",
        fields: { supersedes: [[[2026]], [["Old plan"]], "Plain Note"] },
      }),
    ).toEqual([
      { key: "2026", target: "2026", isPath: false },
      { key: "old plan", target: "Old plan", isPath: false },
      { key: "plain note", target: "Plain Note", isPath: false },
    ]);
    // Ambiguous spellings, decimals, unsafe integers, booleans, null, and missing text stay ignored.
    for (const bad of [
      { text: "---\nsupersedes: [[007]]\n---\n", fields: { supersedes: [[7]] } },
      { text: "---\nsupersedes: [[ 2026 ]]\n---\n", fields: { supersedes: [[2026]] } },
      { text: "---\nsupersedes: [[0x10]]\n---\n", fields: { supersedes: [[16]] } },
      { text: "---\nsupersedes: [[0o10]]\n---\n", fields: { supersedes: [[8]] } },
      { text: "---\nsupersedes: [[+2026]]\n---\n", fields: { supersedes: [[2026]] } },
      { text: "---\nsupersedes: [[-0]]\n---\n", fields: { supersedes: [[0]] } },
      { text: "---\nsupersedes: [[1e3]]\n---\n", fields: { supersedes: [[1000]] } },
      { text: "---\nsupersedes: [[2026.0]]\n---\n", fields: { supersedes: [[2026]] } },
      { text: "---\nsupersedes: [[2026.5]]\n---\n", fields: { supersedes: [[2026.5]] } },
      { text: "---\nsupersedes: [[9007199254740992]]\n---\n", fields: { supersedes: [[9007199254740992]] } },
      { text: "---\nsupersedes: [[true]]\n---\n", fields: { supersedes: [[true]] } },
      { text: "---\nsupersedes: [[false]]\n---\n", fields: { supersedes: [[false]] } },
      { text: "---\nsupersedes: [[null]]\n---\n", fields: { supersedes: [[null]] } },
      { fields: { supersedes: [[2026]] } },
    ]) {
      expect(extractSupersedesTargets(bad)).toEqual([]);
    }
    // Quoted strings always work regardless of numeric/boolean/null contents.
    expect(
      extractSupersedesTargets({
        fields: { supersedes: ["[[007]]", "[[0x10]]", "[[2026.5]]", "[[true]]", "[[null]]"] },
      }),
    ).toEqual([
      { key: "007", target: "007", isPath: false },
      { key: "0x10", target: "0x10", isPath: false },
      { key: "2026.5", target: "2026.5", isPath: false },
      { key: "true", target: "true", isPath: false },
      { key: "null", target: "null", isPath: false },
    ]);
    expect(
      extractSupersedesTargets({
        fields: {
          supersedes: ["[[First]]", "first", 123, null, "", "Second", "[[dir/Third|T]]"],
        },
      }),
    ).toEqual([
      { key: "first", target: "First", isPath: false },
      { key: "second", target: "Second", isPath: false },
      { key: "dir/third", target: "dir/Third", isPath: true },
    ]);
    expect(extractSupersedesTargets({})).toEqual([]);
    expect(extractSupersedesTargets({ fields: {} })).toEqual([]);
    expect(extractSupersedesTargets({ fields: { supersedes: { bad: true } } })).toEqual([]);

    const many = Array.from({ length: 40 }, (_, i) => `Note ${i}`);
    const capped = extractSupersedesTargets({ fields: { supersedes: many } });
    expect(capped.length).toBe(SUPERSEDES_MAX_PER_ATOM);
    expect(capped[0]?.key).toBe("note 0");
    expect(capped[31]?.key).toBe("note 31");

    // Explicit array scan cap (`256` entries) stops before scanning huge invalid tails.
    const invalidHead = Array.from({ length: 256 }, () => "");
    expect(extractSupersedesTargets({ fields: { supersedes: [...invalidHead, "Past Scan Cap"] } })).toEqual([]);
  });

  test("sameSupersedesTargets compares keys independent of order", () => {
    const a = extractSupersedesTargets({ fields: { supersedes: ["One", "Two"] } });
    const b = extractSupersedesTargets({ fields: { supersedes: ["[[two]]", "ONE"] } });
    const c = extractSupersedesTargets({ fields: { supersedes: ["One", "Three"] } });
    expect(sameSupersedesTargets(a, b)).toBe(true);
    expect(sameSupersedesTargets(a, c)).toBe(false);
    expect(sameSupersedesTargets([], [])).toBe(true);
  });
});

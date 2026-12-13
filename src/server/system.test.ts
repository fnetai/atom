// The systems Atom runs on (how-do-i-start-atom.md, SH21): Linux, and macOS 15 or later.

import { describe, expect, test } from "bun:test";
import { systemRefusal } from "./system";

describe("the systems Atom runs on", () => {
  test("SH21 macOS 15 (Darwin 24) or later, and Linux; an older macOS is refused, saying why", () => {
    expect(systemRefusal("darwin", "24.0.0")).toBeNull();
    expect(systemRefusal("darwin", "27.2.0")).toBeNull();
    expect(systemRefusal("linux", "6.8.0-1017-azure")).toBeNull();
    expect(systemRefusal("darwin", "23.6.0")).toBe("Atom runs on macOS 15 (Sequoia) or later; this is Darwin 23.6.0");
    expect(systemRefusal("darwin", "22.1.0")).toContain("macOS 15");
    expect(systemRefusal("darwin", "not a version")).toContain("macOS 15");
    // the machine the tests run on is one Atom runs on
    expect(systemRefusal()).toBeNull();
  });
});

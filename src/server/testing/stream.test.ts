import { describe, expect, test } from "bun:test";
import { StreamReader } from "./stream";

describe("StreamReader", () => {
  test("preserves a pending read across repeated short timeout slices when a child writes once after 200 ms", async () => {
    const child = Bun.spawn(
      [process.execPath, "-e", 'setTimeout(() => console.log("vector scan: native (test)"), 200)'],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = new StreamReader(child.stdout as ReadableStream<Uint8Array>);
    try {
      let line: string | null = null;
      for (let i = 0; i < 25 && line === null; i++) {
        line = await out.readUntil(
          text => text.split("\n").find(entry => entry.includes("vector scan:")) ?? null,
          40,
        );
      }
      expect(line).toBe("vector scan: native (test)");
    } finally {
      await out.close();
      await child.exited;
    }
  }, 10_000);
});

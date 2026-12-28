import { describe, expect, spyOn, test } from "bun:test";
import { runEach, splitTestArgs } from "./run-each";

describe("how test:cluster runs its files", () => {
  test("options go to every file's run, and are not files themselves", () => {
    expect(splitTestArgs([])).toEqual({ files: [], options: [] });
    expect(splitTestArgs(["a.test.ts", "b.test.ts"])).toEqual({ files: ["a.test.ts", "b.test.ts"], options: [] });
    expect(splitTestArgs(["a.test.ts", "-t", "a name"])).toEqual({ files: ["a.test.ts"], options: ["-t", "a name"] });
    expect(splitTestArgs(["-t", "a name"])).toEqual({ files: [], options: ["-t", "a name"] });
  });

  test("runs them one after the other, all of them, and answers the first failure", async () => {
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      const codes: Record<string, number> = { a: 0, b: 3, c: 0, d: 4 };
      const started: string[] = [];
      let running = 0;
      const start = (file: string) => {
        started.push(file);
        expect(++running).toBe(1);
        return { exited: Promise.resolve().then(() => (running--, codes[file]!)) };
      };
      expect(await runEach(["a", "b", "c", "d"], start, () => false)).toBe(3);
      expect(started).toEqual(["a", "b", "c", "d"]);
      expect(said.mock.calls).toEqual([["Failed: b, d"]]);
    } finally {
      said.mockRestore();
    }
  });

  test("starts no other file once the run is being stopped", async () => {
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      let stopping = false;
      const started: string[] = [];
      const start = (file: string) => {
        started.push(file);
        // The signal: the run is stopping, and the file that runs is killed.
        stopping = true;
        return { exited: Promise.resolve(143) };
      };
      expect(await runEach(["a", "b"], start, () => stopping)).toBe(143);
      expect(started).toEqual(["a"]);
    } finally {
      said.mockRestore();
    }
  });
});

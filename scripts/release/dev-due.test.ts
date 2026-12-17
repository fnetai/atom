// RT7: tests for `scripts/release/dev-due.ts` (nightly dev skips when commit matches newest dev-N tag).

import { describe, expect, test } from "bun:test";
import { checkDevDue, evaluateDevDue, parseDevTagNumber, selectNewestDevRef, type DevDueApi } from "./dev-due";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const TAG_OBJ = "c".repeat(40);

describe("RT7: scripts/release/dev-due.ts", () => {
  test("parses dev-N tags numerically and ignores non-dev refs", () => {
    expect(parseDevTagNumber("refs/tags/dev-1")).toBe(1);
    expect(parseDevTagNumber("refs/tags/dev-42")).toBe(42);
    expect(parseDevTagNumber("dev-105")).toBe(105);
    expect(parseDevTagNumber("refs/tags/dev")).toBeNull();
    expect(parseDevTagNumber("refs/tags/dev-abc")).toBeNull();
    expect(parseDevTagNumber("refs/tags/v0.1.0-dev.1")).toBeNull();
  });

  test("selects highest numeric dev-N tag (not lexicographic)", () => {
    const picked = selectNewestDevRef([
      { ref: "refs/tags/dev-9", object: { sha: SHA_A, type: "commit" } },
      { ref: "refs/tags/dev-10", object: { sha: SHA_B, type: "commit" } },
      { ref: "refs/tags/dev-2", object: { sha: SHA_A, type: "commit" } },
    ]);
    expect(picked?.tag).toBe("dev-10");
    expect(picked?.number).toBe(10);
    expect(picked?.object.sha).toBe(SHA_B);
  });

  test("skips release when target commit equals newest dev-N tag commit", async () => {
    const api: DevDueApi = {
      async listDevRefs() {
        return [
          { ref: "refs/tags/dev-7", object: { sha: SHA_B, type: "commit" } },
          { ref: "refs/tags/dev-12", object: { sha: SHA_A, type: "commit" } },
        ];
      },
      async peelTag() {
        throw new Error("should not peel commit ref");
      },
    };
    const res = await checkDevDue(SHA_A.toUpperCase(), api);
    expect(res.due).toBe(false);
    expect(res.newestTag).toBe("dev-12");
    expect(res.newestSha).toBe(SHA_A);
  });

  test("releases when target commit differs from newest dev-N tag commit (even if an older dev tag matched)", async () => {
    const api: DevDueApi = {
      async listDevRefs() {
        return [
          { ref: "refs/tags/dev-7", object: { sha: SHA_A, type: "commit" } },
          { ref: "refs/tags/dev-12", object: { sha: SHA_B, type: "commit" } },
        ];
      },
      async peelTag() {
        throw new Error("unused");
      },
    };
    const res = await checkDevDue(SHA_A, api);
    expect(res.due).toBe(true);
    expect(res.newestTag).toBe("dev-12");
    expect(res.newestSha).toBe(SHA_B);
  });

  test("peels annotated dev-N tag objects before comparing commit SHAs", async () => {
    let peeled = 0;
    const api: DevDueApi = {
      async listDevRefs() {
        return [{ ref: "refs/tags/dev-5", object: { sha: TAG_OBJ, type: "tag" } }];
      },
      async peelTag(sha) {
        peeled++;
        expect(sha).toBe(TAG_OBJ);
        return { sha: SHA_A, type: "commit" };
      },
    };
    const res = await checkDevDue(SHA_A, api);
    expect(peeled).toBe(1);
    expect(res.due).toBe(false);
  });

  test("releases when no prior dev-N tags exist", async () => {
    const api: DevDueApi = {
      async listDevRefs() {
        return [];
      },
      async peelTag() {
        throw new Error("unused");
      },
    };
    const res = await checkDevDue(SHA_A, api);
    expect(res.due).toBe(true);
    expect(res.newestTag).toBeNull();
  });

  test("rejects malformed commit SHAs", () => {
    expect(() => evaluateDevDue("not-a-sha", null)).toThrow(/Invalid commit SHA/);
  });
});

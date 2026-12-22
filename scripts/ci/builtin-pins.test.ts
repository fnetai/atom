// FL13, FL14: unit tests for `scripts/ci/builtin-pins.ts` (append-only pin guard against `main`).

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { evaluateBuiltinPinsDiff, type PinTable } from "./builtin-pins";

const H1 = `sha256-${"1".repeat(64)}`;
const H2 = `sha256-${"2".repeat(64)}`;
const H3 = `sha256-${"3".repeat(64)}`;
const H4 = `sha256-${"4".repeat(64)}`;

describe("FL13, FL14: scripts/ci/builtin-pins.ts", () => {
  test("accepts identical pins and append-only new versions", () => {
    const base: PinTable = { "text@1.0.0": { archive: H1, manifest: H2 } };
    const head: PinTable = {
      "text@1.0.0": { archive: H1, manifest: H2 },
      "text@1.1.0": { archive: H3, manifest: H4 },
    };
    expect(evaluateBuiltinPinsDiff(base, head)).toEqual({ ok: true, errors: [] });
  });

  test("accepts one-time migration from legacy string archive pin when archive is unchanged", () => {
    const base: PinTable = { "text@1.0.0": H1 };
    const head: PinTable = { "text@1.0.0": { archive: H1, manifest: H2 } };
    expect(evaluateBuiltinPinsDiff(base, head)).toEqual({ ok: true, errors: [] });
  });

  test("refuses legacy string migration when archive digest changed", () => {
    const base: PinTable = { "text@1.0.0": H1 };
    const head: PinTable = { "text@1.0.0": { archive: H3, manifest: H2 } };
    const res = evaluateBuiltinPinsDiff(base, head);
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toContain("archive digest changed");
  });

  test("refuses modifying archive or manifest on an existing key already on main", () => {
    const base: PinTable = { "text@1.0.0": { archive: H1, manifest: H2 } };
    const changedArchive = evaluateBuiltinPinsDiff(base, { "text@1.0.0": { archive: H3, manifest: H2 } });
    expect(changedArchive.ok).toBe(false);
    expect(changedArchive.errors[0]).toContain("raise version");

    const changedManifest = evaluateBuiltinPinsDiff(base, { "text@1.0.0": { archive: H1, manifest: H4 } });
    expect(changedManifest.ok).toBe(false);
    expect(changedManifest.errors[0]).toContain("raise version");
  });

  test("refuses deleting an existing key already on main", () => {
    const base: PinTable = {
      "text@1.0.0": { archive: H1, manifest: H2 },
      "json@1.0.0": { archive: H3, manifest: H4 },
    };
    const res = evaluateBuiltinPinsDiff(base, { "text@1.0.0": { archive: H1, manifest: H2 } });
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toContain("removed");
  });

  test("refuses malformed pin entries, non-object JSON, and prototype-property bypasses", () => {
    const res = evaluateBuiltinPinsDiff(null, { "text@1.0.0": H1 });
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toContain("must be { archive");

    expect(evaluateBuiltinPinsDiff(null, [] as unknown as PinTable).ok).toBe(false);
    expect(evaluateBuiltinPinsDiff(null, null as unknown as PinTable).ok).toBe(false);
    expect(evaluateBuiltinPinsDiff([] as unknown as PinTable, {}).ok).toBe(false);

    // Prototype property `toString` in `base` must NOT match `Object.prototype.toString` on `head`.
    const protoRes = evaluateBuiltinPinsDiff({ toString: H1 } as unknown as PinTable, {});
    expect(protoRes.ok).toBe(false);
    expect(protoRes.errors[0]).toContain("removed");
  });

  test("CLI fails closed on unresolvable --base-ref and rejects leading '-' option injection", () => {
    const scriptPath = resolve(import.meta.dir, "builtin-pins.ts");

    const missingRef = Bun.spawnSync([process.execPath, scriptPath, "--base-ref", "nonexistent-ref-abc123"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(missingRef.exitCode).not.toBe(0);
    expect(missingRef.stderr.toString("utf8")).toContain("cannot resolve --base-ref");

    const flagInjection = Bun.spawnSync([process.execPath, scriptPath, "--base-ref", "--format=%H"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(flagInjection.exitCode).not.toBe(0);
    expect(flagInjection.stderr.toString("utf8")).toContain("invalid --base-ref");
  });
});

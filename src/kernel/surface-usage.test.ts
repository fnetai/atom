// #297: guards against dead public methods on the store interface (`KernelReader`, `ReadTx`,
// `KernelWriter`, `Kernel`). Every method on those interfaces must either have at least one
// caller in non-test product code under `src/` or appear in `ALLOWED_NO_PRODUCT_CALLER` with an
// explicit reason.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC_ROOT = join(import.meta.dir, "..");
const KERNEL_TS = join(import.meta.dir, "kernel.ts");

/** Methods intentionally kept on the store interface without a direct product caller outside `src/kernel/`. */
const ALLOWED_NO_PRODUCT_CALLER: Readonly<Record<string, string>> = {
  pragma: "Diagnostic SQLite pragma helper inspected by store/upgrade tests and tooling.",
  sweep: "Synchronous full-sweep convenience helper used by kernel/search unit tests; server uses sweepBatch().",
  vecAdvanceBackfill: "Format 19 vector storage API (off by default); called by the background filler (next PR).",
  vecClaimQueue: "Format 19 vector storage API (off by default); called by the background filler (next PR).",
  vecDrainOldGen: "Format 19 vector storage API (off by default); called by the background filler (next PR).",
  vecFailQueue: "Format 19 vector storage API (off by default); called by the background filler (next PR).",
  vecMeta: "Format 19 vector storage API (off by default); called by the background filler and ask routes (next PRs).",
  vecPruneFloor: "Format 19 vector storage API (off by default); called by replica floor pruning (next PRs).",
  vecReadAtomRows: "Format 19 vector storage API (off by default); called by the background filler and VectorIndex sync (next PRs).",
  vecReadSlice: "Format 19 vector storage API (off by default); called by VectorIndex sync (next PRs).",
  vecReadStateSince: "Format 19 vector storage API (off by default); called by VectorIndex sync (next PRs).",
  vecSetModel: "Format 19 vector storage API (off by default); called by Settings/model config routes (next PRs).",
  vecWriteAtom: "Format 19 vector storage API (off by default); called by the background filler (next PR).",
};

function extractInterfaceMethods(source: string, ifaceNames: readonly string[]): string[] {
  const methods = new Set<string>();
  for (const iface of ifaceNames) {
    const startRe = new RegExp(`export interface ${iface}\\b[^{]*\\{`);
    const m = startRe.exec(source);
    if (!m) throw new Error(`Interface ${iface} not found in src/kernel/kernel.ts`);
    let depth = 1;
    let i = m.index + m[0].length;
    const bodyStart = i;
    while (i < source.length && depth > 0) {
      const ch = source[i]!;
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      i++;
    }
    const body = source.slice(bodyStart, i - 1);
    // Match top-level method declarations inside the interface (`name(...): ...` or `name<T>(...): ...`), ignoring comments and readonly fields.
    let lineDepth = 0;
    for (const rawLine of body.split("\n")) {
      const trimmed = rawLine.trim();
      if (lineDepth === 0 && !trimmed.startsWith("//") && !trimmed.startsWith("/*") && !trimmed.startsWith("*") && !trimmed.startsWith("readonly ")) {
        const mm = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/.exec(trimmed);
        if (mm) methods.add(mm[1]!);
      }
      for (const ch of trimmed) {
        if (ch === "{" || ch === "(") lineDepth++;
        else if (ch === "}" || ch === ")") lineDepth = Math.max(0, lineDepth - 1);
      }
    }
  }
  return [...methods].sort();
}

function collectProductFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "testing" || entry === "fixtures") continue;
      collectProductFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".test.ts") && !entry.endsWith(".test.tsx")) {
      // Exclude the store implementation files themselves so interface/impl declarations don't count as callers.
      if (
        full === join(SRC_ROOT, "kernel", "kernel.ts") ||
        full === join(SRC_ROOT, "kernel", "postgres.ts") ||
        full.startsWith(join(SRC_ROOT, "kernel", "search") + "/")
      ) continue;
      out.push(full);
    }
  }
  return out;
}

describe("store interface surface usage (#297)", () => {
  test("every public method on KernelReader / ReadTx / KernelWriter / Kernel has a non-test product caller or an explicit allow-list reason", () => {
    const kernelSrc = readFileSync(KERNEL_TS, "utf8");
    const methods = extractInterfaceMethods(kernelSrc, ["KernelReader", "ReadTx", "KernelWriter", "Kernel"]);
    expect(methods.length).toBeGreaterThan(25);

    const productFiles = collectProductFiles(SRC_ROOT);
    const productSources = productFiles.map(f => readFileSync(f, "utf8"));

    const uncalled: string[] = [];
    for (const name of methods) {
      if (name in ALLOWED_NO_PRODUCT_CALLER) continue;
      const callRe = new RegExp(`\\.${name}\\s*(?:<[^>]*>)?\\s*\\(`);
      const hasCaller = productSources.some(src => callRe.test(src));
      if (!hasCaller) uncalled.push(name);
    }

    expect(uncalled).toEqual([]);
  });
});

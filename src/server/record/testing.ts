// For the tests of who a write is by (C3 of the-record-of-changes.md): what the record of a
// kernel holds after a number.

import type { Change, Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";

/** The number of the newest change. */
export const newest = (kernel: Kernel): number => kernel.changes(Number.MAX_SAFE_INTEGER).last;

/** The changes after a number, read to the end. */
export function since(kernel: Kernel, after: number): Change[] {
  const read: Change[] = [];
  for (;;) {
    const page = kernel.changes(read.at(-1)?.number ?? after, 1000);
    if (page.missed) throw new Error(`the record has forgotten what came after ${after}`);
    if (page.changes.length === 0) return read;
    read.push(...page.changes);
  }
}

/** Who the changes after a number are by, each once, in the order they first wrote. */
export const writers = (kernel: Kernel, after: number): (Id | null)[] => [...new Set(since(kernel, after).map(change => change.by))];

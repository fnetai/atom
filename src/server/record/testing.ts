// For the tests of who a write is by (C3 of the-record-of-changes.md): what the record of a
// kernel holds after a number.

import type { Change, Id } from "../../../contract/model";
import type { ReadTx } from "../../kernel/kernel";

/** The number of the newest change. */
export const newest = async (kernel: ReadTx): Promise<number> => (await kernel.changes(Number.MAX_SAFE_INTEGER)).last;

/** The changes after a number, read to the end. */
export async function since(kernel: ReadTx, after: number): Promise<Change[]> {
  const read: Change[] = [];
  for (;;) {
    const page = await kernel.changes(read.at(-1)?.number ?? after, 1000);
    if (page.missed) throw new Error(`the record has forgotten what came after ${after}`);
    if (page.changes.length === 0) return read;
    read.push(...page.changes);
  }
}

/** Who the changes after a number are by, each once, in the order they first wrote. */
export const writers = async (kernel: ReadTx, after: number): Promise<(Id | null)[]> => [...new Set((await since(kernel, after)).map(change => change.by))];

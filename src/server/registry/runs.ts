// F2: what an administrator let run of a version, as the mark beside it says: an atom named
// `runs:<version>` under the entry, whose doc holds the file and the flows. Read here; it is
// said by a request of its own (`flows/let.ts`), and counts where an address runs (F4).

import type { Atom, Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { CONTROL } from "./files/paths";
import { markName } from "./places";

/** F1: a flow's name is at most this long, in bytes. */
export const FLOW_BYTES = 128;
/** F2: a version may be let run of at most this many flows. */
export const FLOWS_AT_MOST = 64;

export interface Runs {
  /** A path in the version's archive (G18). */
  file: string;
  flows: readonly string[];
}

/** F1: 1 to 128 bytes without a control character. */
export function isFlowName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && Buffer.byteLength(name) <= FLOW_BYTES && !CONTROL.test(name);
}

/** What a mark's doc says, when it says it as F2 writes it. */
export function readRuns(mark: Atom | null): Runs | null {
  if (mark === null) return null;
  const { file, flows } = mark.doc;
  if (typeof file !== "string" || !Array.isArray(flows) || !flows.every(isFlowName)) return null;
  return { file, flows: flows as string[] };
}

/** The mark of a version, and what it says. */
export async function runsOf(kernel: KernelReader, entry: Id, version: string): Promise<{ mark: Atom; runs: Runs } | null> {
  const mark = await kernel.child(entry, markName("runs", version));
  const runs = readRuns(mark);
  return mark === null || runs === null ? null : { mark, runs };
}

// RN10: every leg is of the version the run began with, asked again: before a leg is begun,
// when a run is made, and of the runs at the looks.

import type { KernelReader } from "../../kernel/kernel";
import { ranAs } from "../gateway/flow";
import type { Run, Why } from "./said";

/**
 * Why the run may not go on, or `null` where it may: what began it is gone (`"gone"`: its
 * runs are removed, RN14); the user who answered for it is no administrator any more, is
 * off, or may not get the entry (`writer`); the version, by its number, may not run that
 * file any more (`version`) or does not say the flow (`flow`).
 */
export async function stops(kernel: KernelReader, run: Pick<Run, "source" | "by" | "entry" | "version" | "digest" | "file" | "flow">): Promise<Why | "gone" | null> {
  if ((await kernel.get(run.source)) === null) return "gone";
  const ran = await ranAs(kernel, run.by, run.entry, run.version, run.flow);
  if ("nothing" in ran) return ran.nothing;
  // Another archive, or another file of it, than the run began with: its version runs no more as it was.
  return ran.digest === run.digest && ran.file === run.file ? null : "version";
}

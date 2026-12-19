// TR1, TR9, TR14: where the triggers are. The root `triggers` holds them; what Atom keeps of
// each one's last firing lies in the folder `firings`, which is Atom's own.

import type { Atom } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { isA } from "../types/read";

export const TRIGGERS = "triggers";
export const TRIGGER = "trigger";
export const FIRINGS = "firings";
/** TR9: the type of a trigger's record. */
export const FIRING = "trigger.firing";
/** TR1, TR11: as many triggers as there are at most, and as are read. */
export const TRIGGERS_AT_MOST = 1000;

/** The root, by its urn; a store that a server started before the seed had it has none (TR14). */
export function triggersOf(kernel: KernelReader): Promise<Atom | null> {
  return kernel.byUrn(TRIGGERS);
}

/** The folder of the records; none in such a store either. */
export function firingsOf(kernel: KernelReader): Promise<Atom | null> {
  return kernel.byUrn(FIRINGS);
}

/** Whether a type is a trigger's, or one that extends it (T2). */
export async function isTrigger(kernel: KernelReader, type: string): Promise<boolean> {
  return type === TRIGGER || (await isA(kernel, type, TRIGGER));
}

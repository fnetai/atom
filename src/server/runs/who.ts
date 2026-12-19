// RN7, RN15: who may open what began a run: of an address, who holds `address.open` on it,
// the guest too where it is open to all, and a token only where it names that permission and
// reaches the address (A33); of a trigger, a member of the administrators, with a token one
// that names `flow.run` and reaches the trigger.

import type { KernelReader } from "../../kernel/kernel";
import { may, within, type Asker } from "../asker";
import { isAdministrator } from "../store/users";
import type { Run } from "./said";

export const OPEN = "address.open";
export const FLOW_RUN = "flow.run";

export async function opens(kernel: KernelReader, asker: Asker, run: Pick<Run, "source" | "how">): Promise<boolean> {
  // What began it is there: its runs go when it is not (RN14), and until they went they are not there for anyone.
  const source = await kernel.get(run.source);
  if (source === null) return false;
  if (run.how === "address") return await may(kernel, asker, OPEN, run.source);
  // A33: a token that names atoms is its user on those atoms alone: it has to reach the trigger.
  return (await isAdministrator(kernel, asker.user)) && (asker.scope === undefined || (await within(kernel, asker.scope, FLOW_RUN, source)));
}

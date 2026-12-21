// RN7, RN15, AC3, AG3: who may open what began a run:
// - an active administrator (session, or personal token naming `flow.run` reaching the address or
//   trigger; never an agent per AG3) may open any run whose source their token reaches;
// - otherwise, an address-begun run opens to who holds `address.open` on it (the guest too where
//   it is open to all, and a token/agent only where it names `address.open` and reaches the address, A33).

import type { KernelReader } from "../../kernel/kernel";
import { isActiveAdministrator } from "../activity/access";
import { may, within, type Asker } from "../asker";
import type { Run } from "./said";

export const OPEN = "address.open";
export const FLOW_RUN = "flow.run";

export async function opens(kernel: KernelReader, asker: Asker, run: Pick<Run, "source" | "how">): Promise<boolean> {
  // What began it is there: its runs go when it is not (RN14), and until they went they are not there for anyone.
  const source = await kernel.get(run.source);
  if (source === null) return false;
  // A33, AC3, RN7, RN15: an active administrator (session, or personal token naming `flow.run` reaching `source`)
  // may inspect or send a keyed message to both address-begun and trigger-begun runs.
  if ((await isActiveAdministrator(kernel, asker)) && (asker.scope === undefined || (await within(kernel, asker.scope, FLOW_RUN, source)))) {
    return true;
  }
  if (run.how === "address") return await may(kernel, asker, OPEN, run.source);
  return false;
}

// TR4, TR16: what is asked of a trigger as a request about atoms leaves it: when it is made, when
// any part of it changes, when its type changes, when it is moved. Asked with what the
// types ask (T12), after the permissions: where GW6 is asked of an address.

import { AtomError, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { readable } from "../atoms";
import { RUN } from "../gateway/places";
import { registryOf } from "../registry/places";
import { isAdministrator } from "../store/users";
import { isTrigger } from "./places";
import { TriggerRefusal } from "./refusal";
import { readSaid } from "./said";

/**
 * `type` and `doc` are the atom's as the request leaves it. What it says is what TR2 and TR3
 * take; then it is written by a member of the administrators and by nobody else, with a
 * token one that names `flow.run`: asked after the shape, which tells nothing, and before
 * anything of the entry; and last the entry is one the writer may get, as GW9 asks it: one
 * that is not there and one that may not be got are refused alike, at the same cost. TR16:
 * and after it the place of a trigger by a change, asked the same way: an atom the requests
 * about atoms reach (W14) and the writer may get.
 */
export async function triggerAsLeft(kernel: KernelReader, asker: Asker, type: string, doc: JsonObject): Promise<void> {
  if (!(await isTrigger(kernel, type))) return;
  const said = readSaid(doc);
  if ("wrong" in said) throw new TriggerRefusal(said.wrong);
  const administrator = asker.how !== "guest" && (await isAdministrator(kernel, asker.user)) && (asker.scope === undefined || asker.scope.permissions.includes(RUN));
  if (!administrator) throw new AtomError("permission.denied", RUN);
  const registry = await registryOf(kernel);
  const scope = await kernel.child(registry.id, said.scope);
  const entry = await kernel.child((scope ?? registry).id, said.name);
  const there = scope !== null && entry !== null;
  const got = await may(kernel, asker, "atom.get", (there ? entry : registry).id);
  if (!there || !got) throw new TriggerRefusal("runs.of");
  if (said.on !== undefined && (await readable(kernel, asker, await kernel.get(said.on.under))) === null) throw new TriggerRefusal("on.under");
}

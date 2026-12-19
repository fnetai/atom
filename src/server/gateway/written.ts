// GW2, GW5, GW6, GW9, F1: what is asked of a host or an address as a request about atoms leaves
// it: when it is made, when any part of it changes, when its type changes, when it is moved.
// Asked with what the types ask (T12), after the permissions.

import { AtomError, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { registryOf } from "../registry/places";
import { isAdministrator } from "../store/users";
import { isPart, type Names } from "./names";
import { kindOf, RUN } from "./places";
import { AddressRefusal } from "./refusal";
import { readServes } from "./serves";

/** What the gateway is held to by the start settings. */
export interface Gateway {
  /** GW2: the names a host may have. */
  names: Names;
}

/**
 * `type` and `doc` are the atom's as the request leaves it. A host is named by a name the
 * settings let (GW2) and an address by one part of a path (GW5); a `serves` is one (GW6);
 * and files are of an entry the one who asks may get, as the request is asked, a token
 * within what it names (GW9): an entry that is not there and one that may not be got are
 * refused alike. An address that serves a flow is written by a member of the administrators
 * and by nobody else, with a token one that names `flow.run` (F1): asked after the shape of
 * `serves`, which tells nothing, and before anything of the entry is.
 */
export async function addressAsLeft(kernel: KernelReader, asker: Asker, gateway: Gateway, type: string, doc: JsonObject): Promise<void> {
  const kind = await kindOf(kernel, type);
  if (kind === null) return;
  const name = String(doc.name);
  if (kind === "host" ? !gateway.names.lets(name) : !isPart(name)) throw new AddressRefusal("name");
  if (doc.serves === undefined) return;
  const serves = readServes(doc.serves);
  if ("wrong" in serves) throw new AddressRefusal(serves.wrong);
  if (serves.kind === "redirect") return;
  if (serves.kind === "flow") {
    const administrator = asker.how !== "guest" && (await isAdministrator(kernel, asker.user)) && (asker.scope === undefined || asker.scope.permissions.includes(RUN));
    if (!administrator) throw new AtomError("permission.denied", RUN);
  }
  // What is not there is asked as much as what is: two names looked up and one permission asked,
  // so that the time of a refusal does not tell an entry that may not be got from none.
  const registry = await registryOf(kernel);
  const scope = await kernel.child(registry.id, serves.scope);
  const entry = await kernel.child((scope ?? registry).id, serves.name);
  const there = scope !== null && entry !== null;
  const got = await may(kernel, asker, "atom.get", (there ? entry : registry).id);
  if (!there || !got) throw new AddressRefusal(`serves.${serves.kind}.of`);
}

// GW1, GW16: where the gateway's atoms are. The root `gateway` holds hosts, a host holds
// addresses, and an address holds addresses.

import type { Atom } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { isA } from "../types/read";

export const GATEWAY = "gateway";
export const HOST = "gateway.host";
export const ADDRESS = "gateway.address";
/** GW7: the permission that opens an address. */
export const OPEN = "address.open";
/** F1, F2: the permission a token names to make Atom run code; no role holds it. */
export const RUN = "flow.run";

/** The root, by its urn; a store that a server started before the seed had it has none. */
export function gatewayOf(kernel: KernelReader): Promise<Atom | null> {
  return kernel.byUrn(GATEWAY);
}

/** Whether a type is a host's or an address's, or one that extends it (T2). */
export async function kindOf(kernel: KernelReader, type: string): Promise<"host" | "address" | null> {
  if (type === HOST || (await isA(kernel, type, HOST))) return "host";
  if (type === ADDRESS || (await isA(kernel, type, ADDRESS))) return "address";
  return null;
}

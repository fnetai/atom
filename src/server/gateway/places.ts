// GW1, GW16: where the gateway's atoms are. The root `gateway` holds hosts, a host holds
// addresses, and an address holds addresses.

import type { Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { isA } from "../types/read";

export const GATEWAY = "gateway";
export const HOST = "gateway.host";
export const ADDRESS = "gateway.address";
/** GW7: the permission that opens an address. */
export const OPEN = "address.open";
/** F1, F2: the permission a token names to make Atom run code; no role holds it. */
export const RUN = "flow.run";

/** The root, by its urn; a store that a server started before the seed had it has none. */
export function gatewayOf(kernel: Kernel): Atom | null {
  return kernel.byUrn(GATEWAY);
}

/** Whether a type is a host's or an address's, or one that extends it (T2). */
export function kindOf(kernel: Kernel, type: string): "host" | "address" | null {
  if (type === HOST || isA(kernel, type, HOST)) return "host";
  if (type === ADDRESS || isA(kernel, type, ADDRESS)) return "address";
  return null;
}

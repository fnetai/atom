// What the gateway refuses of a host or an address that a request about atoms would leave
// (GW2, GW5, GW6, GW9): `address.refused`, with the field that is wrong and nothing more.

import { AtomError } from "../../../contract/model";

export class AddressRefusal extends AtomError {
  readonly said: Record<string, string>;
  constructor(field: string) {
    super("address.refused", `field: ${field}`);
    this.said = { field };
  }
}

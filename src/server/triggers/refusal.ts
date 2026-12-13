// TR2, TR3, TR15, TR16: a trigger that is not one is refused by its field.

import { AtomError } from "../../../contract/model";

/** `400 trigger.refused`, with the field that is wrong. */
export class TriggerRefusal extends AtomError {
  readonly said: { field: string };
  constructor(field: string) {
    super("trigger.refused", field);
    this.said = { field };
  }
}

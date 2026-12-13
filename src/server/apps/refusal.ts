// SH5, SH6, SH15: what an app says, or is let, that is not as it may be is refused by its field.

import { AtomError } from "../../../contract/model";

/** `400 app.refused`, with the field that is wrong. */
export class AppRefusal extends AtomError {
  readonly said: { field: string };
  constructor(field: string) {
    super("app.refused", field);
    this.said = { field };
  }
}

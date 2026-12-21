// FL8: what file schema validation refuses — naming the offending path and rule alone,
// never echoing document values or secret content.

import { AtomError } from "../../../contract/model";

export class FileRefusal extends AtomError {
  constructor(
    code: "file.schema_invalid",
    readonly said: Record<string, string>,
  ) {
    super(code, Object.entries(said).map(([key, value]) => `${key}: ${value}`).join(", "));
    this.name = "FileRefusal";
  }
}

/** FL8: `file.schema_invalid`, naming the offending path and rule alone. */
export function schemaInvalid(path: string, rule: string): FileRefusal {
  return new FileRefusal("file.schema_invalid", { path, rule });
}

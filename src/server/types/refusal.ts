// What a type refuses, and what the refusal says (T13): the rule, and the field or the type
// that refused, when they are; nothing of an atom the request did not name, never the doc.

import { AtomError } from "../../../contract/model";

export class TypeRefusal extends AtomError {
  constructor(
    code: "type.refused" | "type.unknown",
    readonly said: Record<string, string>,
  ) {
    super(code, Object.entries(said).map(([key, value]) => `${key}: ${value}`).join(", "));
  }
}

/** T13: `type.refused`, by a rule, with the field or the type that refused. */
export function refused(rule: string, about: { field?: string; type?: string } = {}): TypeRefusal {
  return new TypeRefusal("type.refused", { rule, ...about });
}

/** T1, T13: `type.unknown`, with the type the request said. */
export function unknown(type: string): TypeRefusal {
  return new TypeRefusal("type.unknown", { type });
}

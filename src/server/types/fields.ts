// What a type says of an atom's fields (T3 to T5): there unless optional, of their kind, and a
// reference to an atom there is, of the type it names.

import type { Json, JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { isA, type PathRule } from "./read";
import { refused } from "./refusal";

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** T4: a field found by its parts, among each object's own keys; never in a list; `null` is not there. */
export function fieldAt(doc: JsonObject, parts: string[]): { there: boolean; value?: Json } {
  let at: Json = doc;
  for (const part of parts) {
    if (!isObject(at) || !Object.hasOwn(at, part)) return { there: false };
    at = at[part]!;
  }
  return at === null ? { there: false } : { there: true, value: at };
}

/** T4: whether a value is of a kind. */
function ofKind(value: Json, kind: string): boolean {
  if (kind === "string") return typeof value === "string";
  if (kind === "bool") return typeof value === "boolean";
  if (kind === "number") return typeof value === "number";
  if (kind === "object") return isObject(value);
  return Array.isArray(value);
}

/**
 * T3 to T5: each field the rules name, asked of the whole doc. A reference is asked whether or
 * not the one who asks may see what it names, and the answer does not say whether the atom is
 * missing or of another type. `spared` are fields not asked T5 (A49).
 */
export async function checkFields(kernel: KernelReader, doc: JsonObject, rules: PathRule[], spared: Set<string> = new Set()): Promise<void> {
  for (const rule of rules) {
    const field = fieldAt(doc, rule.parts);
    if (!field.there) {
      if (!rule.optional) throw refused("T3", { field: rule.name });
      continue;
    }
    if (rule.ref) {
      if (spared.has(rule.name)) continue;
      const named = typeof field.value === "string" ? await kernel.get(field.value) : null;
      if (named === null || !(await isA(kernel, named.type, rule.type))) throw refused("T5", { field: rule.name });
    } else if (!ofKind(field.value!, rule.type)) {
      throw refused("T4", { field: rule.name });
    }
  }
}

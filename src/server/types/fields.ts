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
export async function checkFields(
  kernel: KernelReader,
  doc: JsonObject,
  rules: PathRule[],
  spared: Set<string> = new Set(),
  incomingTypes?: ReadonlyMap<string, string>,
): Promise<void> {
  for (const rule of rules) {
    const field = fieldAt(doc, rule.parts);
    if (!field.there) {
      if (!rule.optional) throw refused("T3", { field: rule.name });
      continue;
    }
    if (rule.ref) {
      if (spared.has(rule.name)) continue;
      let targetType: string | null = null;
      if (typeof field.value === "string") {
        targetType = incomingTypes?.get(field.value) ?? (await kernel.place(field.value))?.type ?? null;
      }
      if (targetType === null || !(await isA(kernel, targetType, rule.type))) throw refused("T5", { field: rule.name });
    } else if (!ofKind(field.value!, rule.type)) {
      throw refused("T4", { field: rule.name });
    }
  }
}

/** #297: rewrites string `ref: true` fields (and `doc.links[].target_id`) whose targets lie inside `idMap`. */
export function rewriteRefsInDoc(doc: JsonObject, rules: readonly PathRule[], idMap: ReadonlyMap<string, string>): JsonObject {
  let out: JsonObject = doc;
  const clonePath = (obj: JsonObject, parts: readonly string[], nextVal: string): JsonObject => {
    if (parts.length === 1) {
      return { ...obj, [parts[0]!]: nextVal };
    }
    const head = parts[0]!;
    const child = obj[head];
    if (!isObject(child)) return obj;
    return { ...obj, [head]: clonePath(child, parts.slice(1), nextVal) };
  };
  for (const rule of rules) {
    if (!rule.ref) continue;
    const field = fieldAt(out, rule.parts);
    if (field.there && typeof field.value === "string") {
      const mapped = idMap.get(field.value);
      if (mapped !== undefined) {
        out = clonePath(out, rule.parts, mapped);
      }
    }
  }
  // Also rewrite `doc.links[].target_id` if present (FL17 wiki-links).
  if (Array.isArray(out.links)) {
    let changed = false;
    const nextLinks = out.links.map(entry => {
      if (isObject(entry) && typeof entry.target_id === "string") {
        const mapped = idMap.get(entry.target_id);
        if (mapped !== undefined) {
          changed = true;
          return { ...entry, target_id: mapped };
        }
      }
      return entry;
    });
    if (changed) out = { ...out, links: nextLinks };
  }
  return out;
}

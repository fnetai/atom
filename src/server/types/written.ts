// A type as a request writes it (T10), what keeps a type a type while it is used (T10), and
// Atom's own types (T11).

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { isNonSearchableBuiltinTypeUrn, MARKDOWN_FILE_TYPE_URN } from "../../kernel/text";
import { allTypes, BASE, CHAIN_AT_MOST, KINDS, typeIsThere, readPaths, readValidations, shapeOf, TYPE, TYPES_AT_MOST } from "./read";
import { refused } from "./refusal";

/** T10: whether an atom with this parent and type is a type atom. */
export async function isTypeAtom(kernel: KernelReader, parent_id: Id | null, type: string): Promise<boolean> {
  return type === TYPE && parent_id !== null && parent_id === (await kernel.byUrn("types"))?.id;
}


/** T10: the names a type says: what it extends, the types of its references, its childs and parents. */
async function namesIn(atom: Pick<Atom, "doc" | "config">): Promise<string[]> {
  const named: string[] = [];
  if (typeof atom.doc.extends === "string") named.push(atom.doc.extends);
  const paths = await readPaths(atom.doc.paths, () => true, "lenient");
  if (typeof paths !== "string") named.push(...paths.filter(rule => rule.ref).map(rule => rule.type));
  const validations = readValidations(atom.config?.validations, true);
  if (typeof validations !== "string") named.push(...validations.named);
  return named;
}

/**
 * T10: a type atom as a request makes or changes it, or an atom it makes one: well formed, every
 * name it uses a type there is (itself among them), its chain and the chain of every type that
 * extends it at most eight `extends` and ending; and, for a new type, room under `types`.
 */
export async function checkWrittenType(
  kernel: KernelReader,
  written: { id: Id | null; doc: JsonObject; config: JsonObject | null; urn?: string | null },
  isNew: boolean,
): Promise<void> {
  const types = (await kernel.byUrn("types"))!;
  if (isNew && (await kernel.childrenOfTypeAtLeast(types.id, TYPE, TYPES_AT_MOST))) throw refused("T10", { type: String(written.doc.name) });
  const all = (await allTypes(kernel)).filter(atom => atom.id !== written.id);
  const name = String(written.doc.name);
  const there = new Set([name, ...all.map(atom => atom.name)]);
  const shape = await shapeOf(written.doc, written.config, type => there.has(type), true);
  if (typeof shape === "string") throw refused("T10", { type: name });
  // SR4, T11, FL9: Atom's own types outside the closed 5-URN `type/atom.file*` allowlist mark no search paths and may not inherit any through extends.
  if (isNonSearchableBuiltinTypeUrn(written.urn)) {
    if (shape.paths.some(rule => rule.search === true)) throw refused("T10", { type: name });
    const byName = new Map(all.map(atom => [atom.name, atom]));
    const seenExt = new Set<string>([name]);
    for (let at = shape.extends; at !== null && at !== BASE && !seenExt.has(at); ) {
      seenExt.add(at);
      const parent = byName.get(at);
      if (!parent) break;
      if (parent.urn === MARKDOWN_FILE_TYPE_URN) throw refused("T10", { type: name });
      const pPaths = await readPaths(parent.doc.paths, () => true, "lenient");
      if (typeof pPaths !== "string" && pPaths.some(rule => rule.search === true)) throw refused("T10", { type: name });
      at = typeof parent.doc.extends === "string" ? parent.doc.extends : null;
    }
  }
  // T2: the chain of the type as written, and of each type that extends it at any depth: none
  // comes back on itself or has more than eight `extends`, `atom` not counted.
  const extendsOf = new Map<string, string | null>(all.map(atom => [atom.name, typeof atom.doc.extends === "string" ? atom.doc.extends : null]));
  extendsOf.set(name, shape.extends);
  const starts = new Set([name]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [type, extended] of extendsOf) if (extended !== null && starts.has(extended) && !starts.has(type)) {
      starts.add(type);
      grew = true;
    }
  }
  // SR4, T10, FL9: also refuse adding `search: true` (or extending a searchable ancestor) on a user type
  // when any descendant type is a non-searchable Atom-owned `type/*` atom (closes two-step inheritance).
  const byNameForSearch = new Map(all.map(atom => [atom.name, atom]));
  const hasSearchInChain = async (): Promise<boolean> => {
    if (written.urn === MARKDOWN_FILE_TYPE_URN || shape.paths.some(rule => rule.search === true)) return true;
    const seen = new Set<string>([name]);
    for (let at = shape.extends; at !== null && at !== BASE && !seen.has(at); ) {
      seen.add(at);
      const parent = byNameForSearch.get(at);
      if (!parent) break;
      if (parent.urn === MARKDOWN_FILE_TYPE_URN) return true;
      const pPaths = await readPaths(parent.doc.paths, () => true, "lenient");
      if (typeof pPaths !== "string" && pPaths.some(rule => rule.search === true)) return true;
      at = typeof parent.doc.extends === "string" ? parent.doc.extends : null;
    }
    return false;
  };
  if ([...starts].some(t => t !== name && isNonSearchableBuiltinTypeUrn(byNameForSearch.get(t)?.urn))) {
    if (await hasSearchInChain()) throw refused("T10", { type: name });
  }
  for (const start of starts) {
    const seen = new Set<string>([start]);
    let length = 0;
    for (let at = extendsOf.get(start) ?? null; at !== null && at !== BASE && extendsOf.has(at); at = extendsOf.get(at) ?? null) {
      if (seen.has(at)) throw refused("T2", { type: name });
      seen.add(at);
      if (++length > CHAIN_AT_MOST) throw refused("T2", { type: name });
    }
  }
}

/**
 * T10: a type that atoms are of, or that another type names, is not renamed, moved out of
 * `types`, given another type, or removed.
 */
export async function checkTypeInUse(kernel: KernelReader, type: Atom): Promise<void> {
  if (type.type !== TYPE || type.parent_id !== (await kernel.byUrn("types"))?.id) return;
  if (await kernel.ofTypeAtLeast(type.name, 1)) throw refused("T10", { type: type.name });
  for (const other of await allTypes(kernel)) {
    if (other.id !== type.id && (await namesIn(other)).includes(type.name)) throw refused("T10", { type: type.name });
  }
}

/** T11: Atom's own types, by their urn: not renamed, moved, retyped or removed; `atom` and `atom.type` not changed at all. */
export function keptType(atom: Atom, change: { renamed?: boolean; retyped?: boolean; moved?: boolean; removed?: boolean; changed?: boolean }): void {
  if (atom.urn === null || !atom.urn.startsWith("type/")) return;
  if (change.renamed || change.retyped || change.moved || change.removed) throw new AtomError("atom.kept", atom.urn);
  if ((atom.urn === "type/atom" || atom.urn === "type/atom.type") && change.changed) throw new AtomError("atom.kept", atom.urn);
}

/** T10: what an atom that is not a type says for itself: its paths, and `childs` only, each a type there is. */
export async function checkOwnConfig(kernel: KernelReader, config: JsonObject | null): Promise<void> {
  if (config === null) return;
  // Each name it uses is looked for once: not every type is read for it.
  const there = { has: (name: string) => typeIsThere(kernel, name) };
  const paths = await readPaths(config.paths, rule => (rule.ref ? there.has(rule.type) : (KINDS as readonly string[]).includes(rule.type)), "none");
  if (typeof paths === "string") throw refused("T10", { field: "config.paths" });
  const validations = readValidations(config.validations, false);
  if (typeof validations === "string") throw refused("T10", { field: "config.validations" });
  for (const name of validations.named) {
    if (!(await there.has(name))) throw refused("T10", { field: "config.validations" });
  }
}

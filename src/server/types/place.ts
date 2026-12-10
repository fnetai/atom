// Where an atom may lie and what it may hold (T6), and how many of a type there may be (T7).

import type { Atom, Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { chainOf, COUNT_AT_MOST, isA, NAMES_AT_MOST, type Placing, readValidations, TYPE, type TypeDef, typeNamed } from "./read";
import { refused } from "./refusal";

/** T6: what an atom that is not a type says for itself of its children; nothing for a type atom, whose validations are its atoms'. */
export function ownPlacing(atom: { type: string; config: Atom["config"] }): Placing[] {
  if (atom.type === TYPE) return [];
  const read = readValidations(atom.config?.validations, false);
  return typeof read === "string" ? [] : read.placing;
}

/** T6: what a parent lets its children be: its type's `childs`, through its chain, and its own. */
function parentAllows(kernel: Kernel, parent: Atom): Placing[] {
  const def = typeNamed(kernel, parent.type);
  return [...(def === null ? [] : chainOf(kernel, def).flatMap(link => link.placing)), ...ownPlacing(parent)];
}

/** T6: an atom of this chain under this parent (null: a root): its parents allowed, and the parent's childs allowing it. */
export function checkPlace(kernel: Kernel, type: string, chain: TypeDef[], parent: Atom | null): void {
  for (const placing of chain.flatMap(link => link.placing)) {
    if (placing.parents !== null && (parent === null || !placing.parents.some(name => isA(kernel, parent.type, name)))) throw refused("T6", { type });
  }
  if (parent === null) return;
  for (const placing of parentAllows(kernel, parent)) {
    if (placing.childs !== null && !placing.childs.some(name => isA(kernel, type, name))) throw refused("T6", { type });
  }
}

/** T6: an atom whose type changes, against its children: each of their types allowed by what it now holds, and allowing it as their parent. */
export function checkChildren(kernel: Kernel, atom: { id: Id; type: string; config: Atom["config"] }, chain: TypeDef[]): void {
  const type = atom.type;
  const kinds = kernel.typesOfChildren(atom.id, NAMES_AT_MOST + 1);
  if (kinds.length > NAMES_AT_MOST) throw refused("T6", { type });
  const holds = [...chain.flatMap(link => link.placing), ...ownPlacing(atom)];
  for (const kind of kinds) {
    for (const placing of holds) if (placing.childs !== null && !placing.childs.some(name => isA(kernel, kind, name))) throw refused("T6", { type });
    const def = typeNamed(kernel, kind);
    if (def === null) continue;
    for (const placing of chainOf(kernel, def).flatMap(link => link.placing)) {
      if (placing.parents !== null && !placing.parents.some(name => isA(kernel, type, name))) throw refused("T6", { type });
    }
  }
}

/** T7: how many atoms of a type, up to `most`, by halving: a few searches of the index of types. */
function countUpTo(kernel: Kernel, type: string, most: number): number {
  if (!kernel.ofTypeAtLeast(type, 1)) return 0;
  let low = 1;
  let high = most;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (kernel.ofTypeAtLeast(type, middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** T2: the types under `types` that extend this one, at any depth. */
function extendersOf(kernel: Kernel, name: string): string[] {
  const types = kernel.byUrn("types");
  if (types === null) return [];
  const all = kernel.children(types.id, { limit: 1000 }).atoms.filter(atom => atom.type === TYPE);
  const found = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const atom of all) {
      const extended = atom.doc.extends;
      if (typeof extended === "string" && (extended === name || found.has(extended)) && !found.has(atom.name) && atom.name !== name) {
        found.add(atom.name);
        grew = true;
      }
    }
  }
  return [...found];
}

/** T7: one more atom of this chain does not pass a count of it, or of what it extends, counting the atoms of every type that extends that. */
export function checkCount(kernel: Kernel, chain: TypeDef[]): void {
  for (const link of chain) {
    if (link.count === null) continue;
    let held = 0;
    for (const type of [link.name, ...extendersOf(kernel, link.name)]) {
      held += countUpTo(kernel, type, Math.min(COUNT_AT_MOST, link.count - held));
      if (held >= link.count) throw refused("T7", { type: link.name });
    }
  }
}

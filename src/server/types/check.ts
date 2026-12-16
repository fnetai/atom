// The types asked of a request about atoms (T8, T12, T15), after what the request may do and a
// doc's name and type (R3, R13, R14), in the transaction that writes it, against the types as
// they are before it.

import type { Atom, JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { readDoc } from "../../kernel/rules";
import { checkFields } from "./fields";
import { checkChildren, checkCount, checkPlace } from "./place";
import { BASE, chainOf, readPaths, remembering, TYPE, type TypeDef, typeNamed } from "./read";
import { unknown } from "./refusal";
import { checkOwnConfig, checkTypeInUse, checkWrittenType, isTypeAtom } from "./written";

const DIRECTORY = "atom.user.directory";

/** T1, T2: the chain of the type an atom says, or `type.unknown`. */
function chainFor(kernel: Kernel, type: string): TypeDef[] {
  const def = typeNamed(kernel, type);
  if (def === null) throw unknown(type);
  return withBase(kernel, chainOf(kernel, def));
}

/** T2: every type is an `atom`, as if it extended it: what `atom` says is asked too. */
function withBase(kernel: Kernel, chain: TypeDef[]): TypeDef[] {
  if (chain.some(link => link.name === BASE)) return chain;
  const base = typeNamed(kernel, BASE);
  return base === null ? chain : [...chain, base];
}

/** T2, T3: the paths asked of an atom: its chain's, and, for an atom that is not a type, its own. */
function pathsFor(chain: TypeDef[], type: string, config: JsonObject | null) {
  const own = type === TYPE ? [] : readPaths(config?.paths, () => true, "lenient");
  return [...chain.flatMap(link => link.paths), ...(typeof own === "string" ? [] : own)];
}

/** T8: an atom made: T1 and T3 to T7, and, when it is a type, T10. */
export function typesOnCreate(kernel: Kernel, parent: Atom | null, doc: JsonObject, config: JsonObject | null): void {
  remembering(kernel, () => typesOnCreateAsked(kernel, parent, doc, config));
}

function typesOnCreateAsked(kernel: Kernel, parent: Atom | null, doc: JsonObject, config: JsonObject | null): void {
  const { type } = readDoc(doc);
  const chain = chainFor(kernel, type);
  const isType = isTypeAtom(kernel, parent?.id ?? null, type);
  if (!isType) checkOwnConfig(kernel, config);
  checkFields(kernel, doc, pathsFor(chain, type, config));
  checkPlace(kernel, type, chain, parent);
  checkCount(kernel, chain);
  if (isType) checkWrittenType(kernel, { id: null, doc, config }, true);
}

/**
 * G2: a version the registry publishes: T1 and T3 to T5 of its doc. Where it lies is the
 * registry's to say, not T6's, and it has no config of its own.
 */
export function typesOnPublish(kernel: Kernel, doc: JsonObject): void {
  remembering(kernel, () => {
    const { type } = readDoc(doc);
    checkFields(kernel, doc, pathsFor(chainFor(kernel, type), type, null));
  });
}

/**
 * T8, T9: an atom's doc or config changed: T1 and T3 to T5 of the whole doc it then has; when
 * its type changes, T6 and T7 too; a type atom as T10 says, and one in use keeps its name and type.
 */
export function typesOnUpdate(kernel: Kernel, atom: Atom, doc: JsonObject, config: JsonObject | null, configWritten: boolean): void {
  remembering(kernel, () => typesOnUpdateAsked(kernel, atom, doc, config, configWritten));
}

function typesOnUpdateAsked(kernel: Kernel, atom: Atom, doc: JsonObject, config: JsonObject | null, configWritten: boolean): void {
  const { name, type } = readDoc(doc);
  const renamed = name !== atom.name;
  const retyped = type !== atom.type;
  if (renamed || retyped) checkTypeInUse(kernel, atom);
  const chain = chainFor(kernel, type);
  const isType = isTypeAtom(kernel, atom.parent_id, type);
  // T10: what an atom says for itself is asked when it is written, not again with each change of the doc.
  if (!isType && configWritten) checkOwnConfig(kernel, config);
  // A49: the administrators rename a user's directory to put it away; its name is then not asked T5.
  const spared = renamed && atom.type === DIRECTORY && atom.parent_id === kernel.byUrn("userdirs")?.id ? new Set(["name"]) : new Set<string>();
  checkFields(kernel, doc, pathsFor(chain, type, config), spared);
  if (retyped) {
    checkPlace(kernel, type, chain, atom.parent_id === null ? null : kernel.get(atom.parent_id));
    checkChildren(kernel, { id: atom.id, type, config }, chain);
    // T7: an atom already of a counted type, or of one that extends it, is counted there already.
    checkCount(kernel, chain, atom.type);
  }
  if (isType) checkWrittenType(kernel, { id: atom.id, doc, config, urn: atom.urn }, !isTypeAtom(kernel, atom.parent_id, atom.type));
}

/** T8: an atom moved: T6 against its new parent; a type in use stays under `types`; an atom moved in as a type, T10. */
export function typesOnMove(kernel: Kernel, atom: Atom, to: Atom | null): void {
  remembering(kernel, () => typesOnMoveAsked(kernel, atom, to));
}

function typesOnMoveAsked(kernel: Kernel, atom: Atom, to: Atom | null): void {
  const types = kernel.byUrn("types");
  const leaving = atom.parent_id === types?.id && to?.id !== types?.id;
  if (leaving) checkTypeInUse(kernel, atom);
  // T8: a move asks T6 only: an atom of a type that is not there is asked what its new parent holds.
  const def = typeNamed(kernel, atom.type);
  checkPlace(kernel, atom.type, def === null ? [] : chainOf(kernel, def), to);
  if (to !== null && isTypeAtom(kernel, to.id, atom.type) && !isTypeAtom(kernel, atom.parent_id, atom.type)) {
    checkWrittenType(kernel, { id: atom.id, doc: atom.doc, config: atom.config, urn: atom.urn }, true);
  }
}

/** T10: a type in use is not removed. */
export function typesOnRemove(kernel: Kernel, atom: Atom): void {
  remembering(kernel, () => typesOnRemoveAsked(kernel, atom));
}

function typesOnRemoveAsked(kernel: Kernel, atom: Atom): void {
  checkTypeInUse(kernel, atom);
}

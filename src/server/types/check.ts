// The types asked of a request about atoms (T8, T12, T15), after what the request may do and a
// doc's name and type (R3, R13, R14), in the transaction that writes it, against the types as
// they are before it.

import type { Atom, Id, JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { readDoc } from "../../kernel/rules";
import { checkFields, rewriteRefsInDoc } from "./fields";
import { checkChildren, checkCount, checkPlace } from "./place";
import { BASE, chainOf, readPaths, remembering, TYPE, type TypeDef, typeNamed } from "./read";
import { unknown } from "./refusal";
import { checkOwnConfig, checkTypeInUse, checkWrittenType, isTypeAtom } from "./written";

const DIRECTORY = "atom.user.directory";

/** T1, T2: the chain of the type an atom says, or `type.unknown`. */
async function chainFor(kernel: KernelReader, type: string): Promise<TypeDef[]> {
  const def = await typeNamed(kernel, type);
  if (def === null) throw unknown(type);
  return await withBase(kernel, await chainOf(kernel, def));
}

/** T2: every type is an `atom`, as if it extended it: what `atom` says is asked too. */
async function withBase(kernel: KernelReader, chain: TypeDef[]): Promise<TypeDef[]> {
  if (chain.some(link => link.name === BASE)) return chain;
  const base = await typeNamed(kernel, BASE);
  return base === null ? chain : [...chain, base];
}

/** T2, T3: the paths asked of an atom: its chain's, and, for an atom that is not a type, its own. */
async function pathsFor(chain: TypeDef[], type: string, config: JsonObject | null) {
  const own = type === TYPE ? [] : await readPaths(config?.paths, () => true, "lenient");
  return [...chain.flatMap(link => link.paths), ...(typeof own === "string" ? [] : own)];
}

/** GR1 (Format 18): returns the `ref: true` path rules declared for `(type, config)`. */
export async function refPathsFor(kernel: KernelReader, type: string, config: JsonObject | null) {
  const chain = await chainFor(kernel, type);
  const rules = await pathsFor(chain, type, config);
  return rules.filter(r => r.ref);
}

/** T8: an atom made: T1 and T3 to T7, and, when it is a type, T10. */
export async function typesOnCreate(kernel: KernelReader, parent: Atom | null, doc: JsonObject, config: JsonObject | null): Promise<void> {
  await remembering(kernel, () => typesOnCreateAsked(kernel, parent, doc, config));
}

async function typesOnCreateAsked(kernel: KernelReader, parent: Atom | null, doc: JsonObject, config: JsonObject | null): Promise<void> {
  const { type } = readDoc(doc);
  const chain = await chainFor(kernel, type);
  const isType = await isTypeAtom(kernel, parent?.id ?? null, type);
  if (!isType) await checkOwnConfig(kernel, config);
  await checkFields(kernel, doc, await pathsFor(chain, type, config));
  await checkPlace(kernel, type, chain, parent);
  await checkCount(kernel, chain);
  if (isType) await checkWrittenType(kernel, { id: null, doc, config }, true);
}

/**
 * G2: a version the registry publishes: T1 and T3 to T5 of its doc. Where it lies is the
 * registry's to say, not T6's, and it has no config of its own.
 */
export async function typesOnPublish(kernel: KernelReader, doc: JsonObject): Promise<void> {
  await remembering(kernel, async () => {
    const { type } = readDoc(doc);
    await checkFields(kernel, doc, await pathsFor(await chainFor(kernel, type), type, null));
  });
}

/**
 * T8, T9: an atom's doc or config changed: T1 and T3 to T5 of the whole doc it then has; when
 * its type changes, T6 and T7 too; a type atom as T10 says, and one in use keeps its name and type.
 */
export async function typesOnUpdate(kernel: KernelReader, atom: Atom, doc: JsonObject, config: JsonObject | null, configWritten: boolean): Promise<void> {
  await remembering(kernel, () => typesOnUpdateAsked(kernel, atom, doc, config, configWritten));
}

async function typesOnUpdateAsked(kernel: KernelReader, atom: Atom, doc: JsonObject, config: JsonObject | null, configWritten: boolean): Promise<void> {
  const { name, type } = readDoc(doc);
  const renamed = name !== atom.name;
  const retyped = type !== atom.type;
  if (renamed || retyped) await checkTypeInUse(kernel, atom);
  const chain = await chainFor(kernel, type);
  const isType = await isTypeAtom(kernel, atom.parent_id, type);
  // T10: what an atom says for itself is asked when it is written, not again with each change of the doc.
  if (!isType && configWritten) await checkOwnConfig(kernel, config);
  // A49: the administrators rename a user's directory to put it away; its name is then not asked T5.
  const spared = renamed && atom.type === DIRECTORY && atom.parent_id === (await kernel.byUrn("userdirs"))?.id ? new Set(["name"]) : new Set<string>();
  await checkFields(kernel, doc, await pathsFor(chain, type, config), spared);
  if (retyped) {
    await checkPlace(kernel, type, chain, atom.parent_id === null ? null : await kernel.get(atom.parent_id));
    await checkChildren(kernel, { id: atom.id, type, config }, chain);
    // T7: an atom already of a counted type, or of one that extends it, is counted there already.
    await checkCount(kernel, chain, atom.type);
  }
  if (isType) await checkWrittenType(kernel, { id: atom.id, doc, config, urn: atom.urn }, !(await isTypeAtom(kernel, atom.parent_id, atom.type)));
}

/** T8: an atom moved: T6 against its new parent; a type in use stays under `types`; an atom moved in as a type, T10. */
export async function typesOnMove(kernel: KernelReader, atom: Atom, to: Atom | null): Promise<void> {
  await remembering(kernel, () => typesOnMoveAsked(kernel, atom, to));
}

async function typesOnMoveAsked(kernel: KernelReader, atom: Atom, to: Atom | null): Promise<void> {
  const types = await kernel.byUrn("types");
  const leaving = atom.parent_id === types?.id && to?.id !== types?.id;
  if (leaving) await checkTypeInUse(kernel, atom);
  // T8: a move asks T6 only: an atom of a type that is not there is asked what its new parent holds.
  const def = await typeNamed(kernel, atom.type);
  await checkPlace(kernel, atom.type, def === null ? [] : await chainOf(kernel, def), to);
  if (to !== null && (await isTypeAtom(kernel, to.id, atom.type)) && !(await isTypeAtom(kernel, atom.parent_id, atom.type))) {
    await checkWrittenType(kernel, { id: atom.id, doc: atom.doc, config: atom.config, urn: atom.urn }, true);
  }
}

/** T10: a type in use is not removed. */
export async function typesOnRemove(kernel: KernelReader, atom: Atom): Promise<void> {
  await remembering(kernel, () => typesOnRemoveAsked(kernel, atom));
}

async function typesOnRemoveAsked(kernel: KernelReader, atom: Atom): Promise<void> {
  await checkTypeInUse(kernel, atom);
}

export interface BulkTypeEntry {
  id: Id;
  parent_id: Id | null;
  doc: JsonObject;
  config: JsonObject | null;
}

/**
 * #297 (Draft 6): validates a bulk subtree for Undo and Restore.
 * Unlike Copy (`validateBulkSubtree`), Undo and Restore do NOT re-ask what live atoms say (T3, T4, T5,
 * own config) nor inner placement (inner T6), because dangling refs and grown schemas are normal for
 * live atoms. Asked are ONLY: T1 for every atom's type, T6 for the top atom at `rootParent`, and T7
 * for batch type counts.
 */
export async function validateBinRestore(
  kernel: KernelReader,
  rootParent: Atom | null,
  entries: readonly BulkTypeEntry[],
): Promise<void> {
  await remembering(kernel, async () => {
    const addedPerCounted = new Map<string, { chain: TypeDef[]; count: number }>();

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const { type } = readDoc(e.doc);
      const chain = await chainFor(kernel, type);
      if (i === 0) {
        await checkPlace(kernel, type, chain, rootParent);
      }
      for (const link of chain) {
        if (link.count !== null) {
          const prev = addedPerCounted.get(link.name);
          if (prev) prev.count++;
          else addedPerCounted.set(link.name, { chain: [link], count: 1 });
        }
      }
    }

    for (const { chain, count } of addedPerCounted.values()) {
      await checkCount(kernel, chain, null, count);
    }
  });
}

/**
 * #297: validates a bulk subtree for Copy against live type definitions (T1, T3–T7),
 * rewriting internal `ref: true` references via `idMap` and accounting for batch `T7` counts.
 */
export async function validateBulkSubtree(
  kernel: KernelReader,
  rootParent: Atom | null,
  entries: readonly BulkTypeEntry[],
  idMap?: ReadonlyMap<Id, Id>,
): Promise<JsonObject[]> {
  return await remembering(kernel, async () => {
    const incomingTypes = new Map<Id, string>();
    const incomingById = new Map<Id, { type: string; config: JsonObject | null }>();
    for (const e of entries) {
      const { type } = readDoc(e.doc);
      incomingTypes.set(e.id, type);
      incomingById.set(e.id, { type, config: e.config });
    }

    const addedPerCounted = new Map<string, { chain: TypeDef[]; count: number }>();
    const rewrittenDocs: JsonObject[] = [];

    for (const e of entries) {
      const { type } = readDoc(e.doc);
      const chain = await chainFor(kernel, type);
      const rules = await pathsFor(chain, type, e.config);
      const finalDoc = idMap !== undefined ? rewriteRefsInDoc(e.doc, rules, idMap) : e.doc;
      await checkOwnConfig(kernel, e.config);
      await checkFields(kernel, finalDoc, rules, new Set(), incomingTypes);
      const parentShape =
        e.parent_id === null
          ? null
          : incomingById.get(e.parent_id) ?? (rootParent !== null && rootParent.id === e.parent_id ? rootParent : await kernel.get(e.parent_id));
      await checkPlace(kernel, type, chain, parentShape);
      for (const link of chain) {
        if (link.count !== null) {
          const prev = addedPerCounted.get(link.name);
          if (prev) prev.count++;
          else addedPerCounted.set(link.name, { chain: [link], count: 1 });
        }
      }
      rewrittenDocs.push(finalDoc);
    }

    for (const { chain, count } of addedPerCounted.values()) {
      await checkCount(kernel, chain, null, count);
    }
    return rewrittenDocs;
  });
}

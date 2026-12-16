// A snapshot is a set of atoms written so that it belongs to no store: the ids in it are
// local to the file, and every reference to another atom is written with such an id.
// Loading it gives each atom the id the store assigns and rewrites the references.
//
// The loader uses the model only, so the same code loads the seed into the old Atom and
// into the new one.

import type { Atom, Id, JsonObject, Model } from "./model";

export interface SnapshotAtom {
  /** Local to the file. */
  id: string;
  parent_id: string | null;
  doc: JsonObject;
  config: JsonObject | null;
  urn: string | null;
  /** The atoms that have to exist before this one: its parent and what it refers to. */
  dependsOn: string[];
  /** References that may point forward; they are filled in after every atom exists. */
  deferredDependsOn: string[];
  /** SU1: the seed revision this atom came in (not read by the snapshot loader). */
  since?: number;
  /** SU1: the last seed revision that changed this atom's doc, config or urn (not read by the snapshot loader). */
  changed?: number;
}

export interface Snapshot {
  version: string;
  /** SU1: the revision of the seed (not read by the snapshot loader). */
  revision?: number;
  atoms: SnapshotAtom[];
}

export interface LoadResult {
  created: number;
  updated: number;
  /** Local id to the atom in the store. */
  atoms: Map<string, Atom>;
}

export interface RefPath {
  name: string;
  deferred: boolean;
}

export async function readSnapshot(file: string): Promise<Snapshot> {
  return snapshotOf(await Bun.file(file).text(), file);
}

/** A snapshot from its text, as it is kept in a file; `named` says which, when it is refused. */
export function snapshotOf(text: string, named: string): Snapshot {
  const parsed = Bun.YAML.parse(text) as Snapshot;
  if (parsed?.version !== "0.1.1") throw new Error(`Snapshot ${named}: version ${parsed?.version} is not 0.1.1`);
  return parsed;
}

export async function loadSnapshot(model: Model, snapshot: Snapshot): Promise<LoadResult> {
  const byLocal = new Map(snapshot.atoms.map(a => [a.id, a]));
  const types = new Map(snapshot.atoms.filter(a => a.doc.type === "atom.type").map(a => [a.doc.name as string, a]));
  const result: LoadResult = { created: 0, updated: 0, atoms: new Map() };

  const real = (local: unknown): Id | undefined => (typeof local === "string" ? result.atoms.get(local)?.id : undefined);

  const resolved = (atom: SnapshotAtom, withDeferred: boolean): JsonObject => {
    const doc = structuredClone(atom.doc);
    for (const path of refPaths(atom, types)) {
      if (path.deferred && !withDeferred) continue;
      const local = getIn(doc, path.name);
      if (local === undefined || local === null) continue;
      const id = real(local);
      if (!id) throw new Error(`Snapshot: '${atom.doc.name}' refers at '${path.name}' to '${local}', which is not loaded`);
      setIn(doc, path.name, id);
    }
    return doc;
  };

  // 1. Every atom exists, in the order of what it depends on.
  for (const local of order(snapshot.atoms)) {
    const atom = byLocal.get(local)!;
    const parent_id = atom.parent_id === null ? null : real(atom.parent_id);
    if (parent_id === undefined) throw new Error(`Snapshot: the parent of '${atom.doc.name}' is not loaded`);

    const doc = resolved(atom, false);
    let stored = await model.child(parent_id, doc.name as string);
    if (!stored) {
      stored = await model.create({ parent_id, doc, config: atom.config, urn: atom.urn });
      result.created++;
    }
    result.atoms.set(local, stored);
  }

  // 2. Every atom says what the snapshot says, with all references in place.
  for (const atom of snapshot.atoms) {
    const stored = result.atoms.get(atom.id)!;
    const doc = resolved(atom, true);
    const same =
      Bun.deepEquals(stored.doc, doc) && Bun.deepEquals(stored.config ?? null, atom.config ?? null) && (stored.urn ?? null) === (atom.urn ?? null);
    if (same) continue;
    result.atoms.set(atom.id, await model.update(stored.id, { doc, config: atom.config ?? null, urn: atom.urn ?? null }));
    result.updated++;
  }

  return result;
}

/**
 * The places of a doc that hold the id of another atom: named by its type, by what its type
 * extends (S5, T2: eight at most, ending where a type is not in the file or comes again), and by
 * its own config.
 */
export function refPaths(atom: SnapshotAtom, types: Map<string, SnapshotAtom>): RefPath[] {
  const type = types.get(atom.doc.type as string);
  if (!type) throw new Error(`Snapshot: the type '${atom.doc.type}' of '${atom.doc.name}' is not in the snapshot`);
  const chain = [type];
  for (let at = type; typeof at.doc.extends === "string" && chain.length <= 8; ) {
    const next = types.get(at.doc.extends);
    if (next === undefined || chain.includes(next)) break;
    chain.push(next);
    at = next;
  }
  const declared = [...chain.flatMap(link => asPaths(link.doc.paths)), ...asPaths(atom.config?.paths)];
  return declared.filter(p => p.ref === true).map(p => ({ name: p.name as string, deferred: p.deferred === true }));
}

function asPaths(value: unknown): JsonObject[] {
  return Array.isArray(value) ? (value as JsonObject[]) : [];
}

export function order(atoms: SnapshotAtom[]): string[] {
  const byId = new Map(atoms.map(a => [a.id, a]));
  const sorted: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    sorted.push(id);
  };
  for (const atom of atoms) visit(atom.id);
  return sorted;
}

export function getIn(doc: JsonObject, path: string): unknown {
  let at: unknown = doc;
  for (const key of path.split(".")) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as JsonObject)[key];
  }
  return at;
}

export function setIn(doc: JsonObject, path: string, value: string): void {
  const keys = path.split(".");
  let at = doc;
  for (const key of keys.slice(0, -1)) at = at[key] as JsonObject;
  at[keys[keys.length - 1]!] = value;
}

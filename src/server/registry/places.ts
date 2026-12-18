// Where the registry's atoms lie (the-registry.md): `registry` > `@scope` > `name` > `1.2.3`,
// and beside a version the marks that say it was taken back or withdrawn (G15), or let run (F2). A scope, an
// entry and a version are found by their names, whoever asks; who may see them is asked by
// the request that names them.

import { AtomError, type Atom, type Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { isA, typeNamed } from "../types/read";
import { order, readVersion, type Version } from "./versions";

export const REGISTRY = "registry";
export const SCOPE = "registry.scope";
export const ENTRY = "registry.entry";
export const VERSION = "registry.version";
export const MARK = "registry.mark";

/** G5: an entry has at most this many versions. */
export const VERSIONS_AT_MOST = 10_000;

/** G15, F2: the marks a version may have. No version is named so: a version begins with a digit. */
export type Mark = "yanked" | "withdrawn" | "runs" | "app";
export const markName = (mark: Mark, version: string): string => `${mark}:${version}`;

/** The root of the registry, which the seed makes. */
export async function registryOf(kernel: KernelReader): Promise<Atom> {
  const registry = await kernel.byUrn(REGISTRY);
  if (registry === null) throw new AtomError("store.failed", "the store has no registry: it was made before the registry was, and the seed was not loaded into it since");
  return registry;
}

/** Whether an atom lies at or below `registry`. */
export async function inRegistry(kernel: KernelReader, atom: Atom | null): Promise<boolean> {
  const registry = await kernel.byUrn(REGISTRY);
  return atom !== null && registry !== null && atom.path.includes(registry.id);
}

/** Whether an atom lies below an entry of the registry: a version, or a mark. */
export async function belowAnEntry(kernel: KernelReader, atom: Atom | null): Promise<boolean> {
  const registry = await kernel.byUrn(REGISTRY);
  if (atom === null || registry === null) return false;
  const at = atom.path.indexOf(registry.id);
  // registry, its scope, its entry, and then what is below.
  return at !== -1 && atom.path.length - at > 3;
}

/** G2: a kind is a type that extends `registry.entry`, whose versions are of `<kind>.version`, which extends `registry.version`. */
export async function isKind(kernel: KernelReader, kind: string): Promise<boolean> {
  const versions = `${kind}.version`;
  return (
    kind !== ENTRY &&
    (await typeNamed(kernel, kind)) !== null &&
    (await isA(kernel, kind, ENTRY)) &&
    versions !== VERSION &&
    (await typeNamed(kernel, versions)) !== null &&
    (await isA(kernel, versions, VERSION))
  );
}

/** A scope with one of its entries and one of its versions, as far as they are there. */
export interface Place {
  registry: Atom;
  scope: Atom | null;
  entry: Atom | null;
  version: Atom | null;
}

export async function placeOf(kernel: KernelReader, scope: string, name?: string, version?: string): Promise<Place> {
  const registry = await registryOf(kernel);
  const found = await kernel.child(registry.id, scope);
  const entry = found === null || name === undefined ? null : await kernel.child(found.id, name);
  return { registry, scope: found, entry, version: entry === null || version === undefined ? null : await kernel.child(entry.id, version) };
}

/** What an entry holds, by the names of its children alone. */
export interface Held {
  /** Its versions, the highest first. */
  versions: { name: string; version: Version }[];
  /** The versions that are taken back, those that are withdrawn, and those that were let run (F2), as they are named. */
  yanked: Set<string>;
  withdrawn: Set<string>;
  runs: Set<string>;
}

/**
 * G13 to G15: the versions of an entry, the highest first, and which of them are taken back
 * or withdrawn, read from the names of its children alone (H20): no version is read to be
 * ordered, or to learn whether a range may give it.
 */
export async function heldBy(kernel: KernelReader, entry: Id): Promise<Held> {
  const held: Held = { versions: [], yanked: new Set(), withdrawn: new Set(), runs: new Set() };
  let after: string | undefined;
  for (;;) {
    const names = await kernel.namesOfChildren(entry, 1000, after);
    for (const name of names) {
      const version = readVersion(name);
      if (version !== null) held.versions.push({ name, version });
      else if (name.startsWith("yanked:")) held.yanked.add(name.slice("yanked:".length));
      else if (name.startsWith("withdrawn:")) held.withdrawn.add(name.slice("withdrawn:".length));
      else if (name.startsWith("runs:")) held.runs.add(name.slice("runs:".length));
    }
    if (names.length < 1000) break;
    after = names.at(-1);
  }
  held.versions.sort((a, b) => order(b.version, a.version));
  return held;
}

/** G15: whether a version has a mark, asked of the one version. */
export async function marked(kernel: KernelReader, entry: Id, mark: Mark, version: string): Promise<boolean> {
  return (await kernel.child(entry, markName(mark, version))) !== null;
}

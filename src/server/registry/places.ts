// Where the registry's atoms lie (the-registry.md): `registry` > `@scope` > `name` > `1.2.3`.
// A scope, an entry and a version are found by their names, whoever asks; who may see them is
// asked by the request that names them.

import { AtomError, type Atom, type Id } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { isA, typeNamed } from "../types/read";
import { order, readVersion, type Version } from "./versions";

export const REGISTRY = "registry";
export const SCOPE = "registry.scope";
export const ENTRY = "registry.entry";
export const VERSION = "registry.version";

/** G5: an entry has at most this many versions. */
export const VERSIONS_AT_MOST = 10_000;

/** The root of the registry, which the seed makes. */
export function registryOf(kernel: Kernel): Atom {
  const registry = kernel.byUrn(REGISTRY);
  if (registry === null) throw new AtomError("store.failed", "the store has no registry: it was made before the registry was, and the seed was not loaded into it since");
  return registry;
}

/** Whether an atom lies at or below `registry`. */
export function inRegistry(kernel: Kernel, atom: Atom | null): boolean {
  const registry = kernel.byUrn(REGISTRY);
  return atom !== null && registry !== null && atom.path.includes(registry.id);
}

/** G2: a kind is a type that extends `registry.entry`, whose versions are of `<kind>.version`, which extends `registry.version`. */
export function isKind(kernel: Kernel, kind: string): boolean {
  const versions = `${kind}.version`;
  return kind !== ENTRY && typeNamed(kernel, kind) !== null && isA(kernel, kind, ENTRY) && versions !== VERSION && typeNamed(kernel, versions) !== null && isA(kernel, versions, VERSION);
}

/** A scope with one of its entries and one of its versions, as far as they are there. */
export interface Place {
  registry: Atom;
  scope: Atom | null;
  entry: Atom | null;
  version: Atom | null;
}

export function placeOf(kernel: Kernel, scope: string, name?: string, version?: string): Place {
  const registry = registryOf(kernel);
  const found = kernel.child(registry.id, scope);
  const entry = found === null || name === undefined ? null : kernel.child(found.id, name);
  return { registry, scope: found, entry, version: entry === null || version === undefined ? null : kernel.child(entry.id, version) };
}

/**
 * G13, G14: the versions of an entry, the highest first, by their names alone (H20): no
 * version is read to be ordered. A child whose name is no version is not one.
 */
export function versionsOf(kernel: Kernel, entry: Id): { name: string; version: Version }[] {
  const found: { name: string; version: Version }[] = [];
  let after: string | undefined;
  for (;;) {
    const names = kernel.namesOfChildren(entry, 1000, after);
    for (const name of names) {
      const version = readVersion(name);
      if (version !== null) found.push({ name, version });
    }
    if (names.length < 1000) break;
    after = names.at(-1);
  }
  return found.sort((a, b) => order(b.version, a.version));
}

/** G5: how many children an entry has, counted by their names, up to `most`. */
export function heldBy(kernel: Kernel, entry: Id, most: number): number {
  let held = 0;
  let after: string | undefined;
  while (held < most) {
    const names = kernel.namesOfChildren(entry, 1000, after);
    held += names.length;
    if (names.length < 1000) break;
    after = names.at(-1);
  }
  return held;
}

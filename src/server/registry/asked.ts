// What the registry's requests share: who asks, what a request names, and where a publish
// would make its first atom.

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { Files } from "./files/folder";
import { readable, type AskerOf } from "../atoms";
import type { Guard } from "../changes";
import type { Log, Params } from "../serve";
import { readName, readScope } from "./names";
import type { Place } from "./places";
import { readVersion } from "./versions";

/** What a request of the registry is answered with: the store, who asks, and the guard of a change (W11). */
export interface Registry {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
  archives: Archives;
  log?: Log;
}

/** G16 to G21: where the archives are kept, and what they are held to. */
export interface Archives {
  files: Files;
  /** G19: the longest archive, in bytes. */
  limit: number;
  /** G18: the most an archive unpacks to, in bytes. */
  unpackedLimit: number;
  /** G21: the room that has to be left on the disk of the archives, in bytes. */
  free: number;
  /** G17: how long an upload may take, in milliseconds. */
  uploadMs: number;
  /** G17: how many uploads of each user are on their way, in this process. */
  uploading: Map<string, number>;
  /** The time, for tests to move. */
  now: () => number;
}

/** W10, W11: who asks a change, found before anything of the request is read. */
export async function changedBy(at: Registry, req: Request): Promise<Asker> {
  const asker = await at.askerOf(req);
  at.guard(req, asker);
  // AG3: an agent writes nothing at or below `registry` (MC8), and neither takes back nor withdraws a version (G15).
  if (asker.agent !== undefined) throw new AtomError("permission.denied", req.method === "DELETE" ? "atom.delete" : "atom.create");
  return asker;
}

/** G1: the scope and the name a path names. */
export function namedBy(params: Params): { scope: string; name: string } {
  return { scope: readScope(params.scope!), name: readName(params.name!) };
}

/** G16: an archive is named by its digest. */
export const DIGEST = /^sha256-[0-9a-f]{64}$/;

/** G3: the version a path names, as it is written. */
export function versionBy(params: Params): string {
  const text = params.version ?? params.what!;
  if (readVersion(text) === null) throw new AtomError("input.invalid", "a version: x.y.z, with an optional prerelease");
  return text;
}

/** G8: only one who is signed in, or a token, changes the registry; the guest does not, whatever it is granted. */
export function signedIn(asker: Asker, permission = "atom.create"): void {
  if (asker.how === "guest") throw new AtomError("permission.denied", permission);
}

export function objectOr(value: unknown, what: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AtomError("input.invalid", `${what}: an object`);
  return value as JsonObject;
}

/** A body that holds these keys and no other. */
export function onlyKeys(body: JsonObject, keys: readonly string[]): void {
  for (const key of Object.keys(body)) if (!keys.includes(key)) throw new AtomError("input.invalid", `the body: ${keys.join(", ")}`);
}

/**
 * G7, G8: where a publish, or the making of a scope, makes its first atom, as the one who
 * asks may know it. An entry or a scope that is there and may not be got is, for them, not
 * there: what is asked is asked of the atom above it, as of a name that is new, and only who
 * may create there is told, last, that the name is taken (W6).
 */
export interface Into {
  /** The atom the first new one is made in: `registry`, the scope, or the entry. */
  into: Atom;
  /** The scope and the entry, when the one who asks may get them. */
  scope: Atom | null;
  entry: Atom | null;
  /** A scope or an entry of that name is there, and may not be got. */
  taken: boolean;
}

export async function intoOf(kernel: KernelReader, asker: Asker, place: Place): Promise<Into> {
  const entry = place.entry === null ? null : await readable(kernel, asker, place.entry);
  // An entry may be got though its scope may not: it has a grant list of its own.
  if (entry !== null) return { into: entry, scope: place.scope, entry, taken: false };
  const scope = place.scope === null ? null : await readable(kernel, asker, place.scope);
  if (scope !== null) return { into: scope, scope, entry: null, taken: place.entry !== null };
  return { into: place.registry, scope: null, entry: null, taken: place.scope !== null };
}

// What the registry's requests share: who asks, and what a request names.

import { AtomError, type JsonObject } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Asker } from "../asker";
import type { AskerOf } from "../atoms";
import type { Guard } from "../changes";
import type { Params } from "../serve";
import { readName, readScope } from "./names";
import { readVersion } from "./versions";

/** What a request of the registry is answered with: the store, who asks, and the guard of a change (W11). */
export interface Registry {
  kernel: Kernel;
  askerOf: AskerOf;
  guard: Guard;
}

/** W10, W11: who asks a change, found before anything of the request is read. */
export function changedBy(at: Registry, req: Request): Asker {
  const asker = at.askerOf(req);
  at.guard(req, asker);
  return asker;
}

/** G1: the scope and the name a path names. */
export function namedBy(params: Params): { scope: string; name: string } {
  return { scope: readScope(params.scope!), name: readName(params.name!) };
}

/** G3: the version a path names, as it is written. */
export function versionBy(params: Params): string {
  const text = params.version ?? params.what!;
  if (readVersion(text) === null) throw new AtomError("input.invalid", "a version: x.y.z, with an optional prerelease");
  return text;
}

/** G8: only one who is signed in, or a token, publishes; the guest does not, whatever it is granted. */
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

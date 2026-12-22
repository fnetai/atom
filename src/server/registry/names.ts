// G1: a name of the registry is `@scope/name`. Each part is 1 to 64 bytes of `a` to `z`, `0`
// to `9`, `-`, `.` and `_`, beginning with a letter or a digit; two scopes that are the same
// without their `-`, `.` and `_` are one scope.

import { AtomError } from "../../../contract/model";

const PART = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The scope's atom is named as it is written, with its `@`: `@acme`. */
export function readScope(part: string): string {
  if (!part.startsWith("@") || !PART.test(part.slice(1))) throw new AtomError("input.invalid", "a scope: @ and 1 to 64 of a-z, 0-9, -, . and _");
  return part;
}

export function readName(part: string): string {
  if (!PART.test(part)) throw new AtomError("input.invalid", "a name: 1 to 64 of a-z, 0-9, -, . and _");
  return part;
}

/** W18: the urn a scope is found by whatever its `-`, `.` and `_`: `registry/acme`. */
export function alikeUrn(scope: string): string {
  return `registry/${scope.slice(1).replace(/[-._]/g, "")}`;
}

/** FL10, FL14: Atom's reserved built-in app scope (`@avioos`) and its canonical urn. */
export const BUILTIN_SCOPE = "@avioos";
export const BUILTIN_SCOPE_URN = "registry/avioos";

/** FL14, G22: true for `@avioos` and any look-alike (`@avio-os`, `@avio_os`, `@avio.os`). */
export function isBuiltinScope(scope: string): boolean {
  return alikeUrn(scope) === BUILTIN_SCOPE_URN;
}

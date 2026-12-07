// The rules that need no store: what a doc has to say, what an id is, what a path is.

import { AtomError, type Id, type JsonObject } from "../../contract/model";

/** Ids are joined with this to make the stored path. An id never contains it. */
export const SEPARATOR = "/";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ID_LENGTH = 12;

/** R4. Random, so that two stores never give the same id and an id says nothing about its atom. */
export function newId(): Id {
  const bytes = crypto.getRandomValues(new Uint8Array(ID_LENGTH));
  let id = "";
  // 256 is not a multiple of 62, so the low values are a little more likely. For an id
  // that only has to be unique, that does not matter.
  for (const byte of bytes) id += ALPHABET[byte % ALPHABET.length];
  return id;
}

export interface Named {
  name: string;
  type: string;
  system: boolean;
}

/** R2, R3, R6. Reads the name, the type and the system mark from a doc, or refuses it. */
export function readDoc(doc: JsonObject): Named {
  const { name, type } = doc;
  if (typeof name !== "string" || name === "") throw new AtomError("atom.name_required");
  if (typeof type !== "string" || type === "") throw new AtomError("atom.type_required");
  return { name, type, system: doc.system === true };
}

/** H4. */
export function pathUnder(parentPath: string | null, id: Id): string {
  return parentPath === null ? id : parentPath + SEPARATOR + id;
}

/** Whether `path` is `ancestor` itself or lies below it. */
export function isAtOrUnder(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(ancestor + SEPARATOR);
}

/**
 * Everything strictly below `path` lies in [lower, upper): the separator is followed in
 * the character set by the one used for `upper`, so the range holds exactly the paths
 * that start with `path` and a separator.
 */
export function below(path: string): { lower: string; upper: string } {
  return { lower: path + SEPARATOR, upper: path + String.fromCharCode(SEPARATOR.charCodeAt(0) + 1) };
}

// The rules that need no store: what may come in, what a doc has to say, what an id is,
// what a path is.

import { AtomError, DOC_LIMIT, NAME_LIMIT, PAGE, PAGE_LIMIT, type Id, type JsonObject, type PageRequest } from "../../contract/model";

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

export interface Said {
  name: string;
  type: string;
  system: boolean;
  /** The doc as it is stored. */
  json: string;
}

/** R2, R3, R6, R13, R14. Reads the name, the type and the system mark from a doc, or refuses it. */
export function readDoc(doc: unknown): Said {
  if (!isObject(doc)) throw new AtomError("input.invalid", "doc: an object");
  const { name, type } = doc;
  if (typeof name !== "string" || name === "") throw new AtomError("atom.name_required");
  if (typeof type !== "string" || type === "") throw new AtomError("atom.type_required");
  if (!name.isWellFormed() || Buffer.byteLength(name, "utf8") > NAME_LIMIT) {
    throw new AtomError("atom.name_invalid", `a name is well-formed text of at most ${NAME_LIMIT} bytes`);
  }
  return { name, type, system: doc.system === true, json: sized(doc, "doc") };
}

/** R14. A config as it is stored: an object or nothing. */
export function readConfig(config: unknown): string | null {
  if (config === null || config === undefined) return null;
  if (!isObject(config)) throw new AtomError("input.invalid", "config: an object or null");
  return sized(config, "config");
}

/** R14. A urn: text of at most NAME_LIMIT bytes, or nothing. */
export function readUrn(urn: unknown): string | null {
  if (urn === null || urn === undefined) return null;
  if (typeof urn !== "string" || urn === "" || !urn.isWellFormed() || Buffer.byteLength(urn, "utf8") > NAME_LIMIT) {
    throw new AtomError("input.invalid", `urn: well-formed text of at most ${NAME_LIMIT} bytes, or null`);
  }
  return urn;
}

/** R14. */
export function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new AtomError("input.invalid", `${what}: text`);
  return value;
}

/** R14. */
export function textOrNull(value: unknown, what: string): string | null {
  return value === null ? null : text(value, what);
}

/** R14. */
export function textOrNothing(value: unknown, what: string): string | null {
  return value === undefined || value === null ? null : text(value, what);
}

/** H15. What a page request asks for, or `page.invalid`. The mark is still sealed. */
export function asked(page: PageRequest | undefined): { after: string | null; limit: number } {
  const given: unknown = page;
  if (given !== undefined && !isObject(given)) throw new AtomError("page.invalid", "a page request is an object");
  const limit: unknown = page?.limit ?? PAGE;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT) {
    throw new AtomError("page.invalid", `limit: a whole number from 1 to ${PAGE_LIMIT}`);
  }
  const after: unknown = page?.after ?? null;
  if (after !== null && typeof after !== "string") throw new AtomError("page.invalid", "after: the next of the page before");
  return { after, limit };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sized(value: JsonObject, what: string): string {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") > DOC_LIMIT) throw new AtomError("atom.too_large", `${what}: at most ${DOC_LIMIT} bytes as JSON`);
  return json;
}

/** H4. */
export function pathUnder(parentPath: string | null, id: Id): string {
  return parentPath === null ? id : parentPath + SEPARATOR + id;
}

/** H17. The level of the atom at a path: a root is at level 1. */
export function levelOf(path: string): number {
  let level = 1;
  for (let at = path.indexOf(SEPARATOR); at !== -1; at = path.indexOf(SEPARATOR, at + 1)) level++;
  return level;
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

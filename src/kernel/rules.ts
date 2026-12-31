// The rules that need no store: what may come in, what a doc has to say, what an id is,
// what a path is.

import { AtomError, DOC_DEPTH, DOC_LIMIT, NAME_LIMIT, PAGE, PAGE_LIMIT, type Id, type JsonObject, type PageRequest } from "../../contract/model";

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
  /** GR1: `doc.text` when present as a string, read without re-parsing `json`. */
  text: string | null;
  /** The doc as it is stored. */
  json: string;
}

/** R2, R3, R5, R6, R13, R14. Reads the name, the type and the system mark from a doc, or refuses it. */
export function readDoc(doc: unknown): Said {
  if (!isObject(doc)) throw new AtomError("input.invalid", "doc: an object");
  // What is read here is what is stored: the name and the type come from the doc as it
  // was written down, not from a second look at what was given.
  const { value, json } = stored(doc, "doc");
  const { name, type } = value;
  if (typeof name !== "string" || name === "") throw new AtomError("atom.name_required");
  if (typeof type !== "string" || type === "") throw new AtomError("atom.type_required");
  if (!fits(name)) throw new AtomError("atom.name_invalid", `a name is well-formed text of at most ${NAME_LIMIT} bytes`);
  if (!fits(type)) throw new AtomError("atom.type_invalid", `a type is well-formed text of at most ${NAME_LIMIT} bytes`);
  return { name, type, system: value.system === true, text: typeof value.text === "string" ? value.text : null, json };
}

/** R13, R14. A config as it is stored: an object or nothing. */
export function readConfig(config: unknown): string | null {
  if (config === null || config === undefined) return null;
  if (!isObject(config)) throw new AtomError("input.invalid", "config: an object or null");
  return stored(config, "config").json;
}

/** R13, R14. A urn: well-formed text of at most NAME_LIMIT bytes, or nothing. */
export function readUrn(urn: unknown): string | null {
  if (urn === null || urn === undefined) return null;
  if (typeof urn !== "string" || urn === "") throw new AtomError("input.invalid", "urn: text or null");
  if (!fits(urn)) throw new AtomError("atom.urn_invalid", `a urn is well-formed text of at most ${NAME_LIMIT} bytes`);
  return urn;
}

/** R12, R14. The revision an update expects, when it says one. */
export function readExpecting(expecting: unknown): number | null {
  if (expecting === undefined) return null;
  if (typeof expecting !== "number" || !Number.isInteger(expecting) || expecting < 1) {
    throw new AtomError("input.invalid", "expecting: the revision of the atom, a whole number");
  }
  return expecting;
}

/**
 * R14. An id, a name, a permission: text that is there, and no longer than a name can be.
 * Nothing in a store is named by more, so nothing longer can be meant.
 */
export function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "" || !fits(value)) {
    throw new AtomError("input.invalid", `${what}: well-formed text of at most ${NAME_LIMIT} bytes`);
  }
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

/** The role a grant names, read from its doc; nothing when the doc does not say one. */
export function roleOf(doc: string): string | null {
  try {
    const role = (JSON.parse(doc) as JsonObject).role_id;
    return typeof role === "string" ? role : null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Well-formed text of at most NAME_LIMIT bytes, with no NUL (R13, CL2). */
function fits(value: string): boolean {
  return !value.includes("\u0000") && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= NAME_LIMIT;
}

/**
 * R5, R13, R14. A doc or a config as it is stored, when it is something JSON can hold as
 * it is and is not too large. The answer is the JSON and the value read back from it.
 *
 * R5 says that what is stored is what was given. So the value is looked at (`holdable`),
 * written down, read back, and the two are compared: a value that shows one thing to one
 * look and another to the next, or that writes itself down as something it is not, is
 * refused. What is read back is plain data, and it is what the limits are measured on.
 */
function stored(value: JsonObject, what: string): { value: JsonObject; json: string } {
  const unheld = () => new AtomError("input.invalid", `${what}: only what JSON can hold as it is`);
  try {
    holdable(value, what, 1);
  } catch (error) {
    // What a value throws when it is looked at is not a failure of its own: the value cannot be held.
    throw error instanceof AtomError ? error : unheld();
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new AtomError("input.invalid", `${what}: only what JSON can hold as it is`);
  }
  if (typeof json !== "string") throw new AtomError("input.invalid", `${what}: only what JSON can hold as it is`);
  if (Buffer.byteLength(json, "utf8") > DOC_LIMIT) throw new AtomError("atom.too_large", `${what}: at most ${DOC_LIMIT} bytes as JSON`);

  const back: unknown = JSON.parse(json);
  if (!isObject(back)) throw new AtomError("input.invalid", `${what}: an object`);
  nested(back, what, 1);
  let same: boolean;
  try {
    same = Bun.deepEquals(back, value, true);
  } catch {
    throw unheld();
  }
  if (!same) throw unheld();
  return { value: back, json };
}

/**
 * R5: what is stored is what was given. So what JSON would change or drop is refused: a
 * number that is not finite or is a zero with a sign, a date, a value that is not there, a
 * key that is not text, a field that is not listed, a list with more than its items,
 * anything that is not plain data.
 * What refers to itself is, by that, nested too deep.
 */
function holdable(value: unknown, what: string, level: number): void {
  if (value === null) return;
  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (Number.isFinite(value) && !Object.is(value, -0)) return;
      throw new AtomError("input.invalid", `${what}: a number that JSON can hold`);
    case "object":
      break;
    default:
      throw new AtomError("input.invalid", `${what}: only what JSON can hold as it is`);
  }
  if (level > DOC_DEPTH) throw new AtomError("atom.too_large", `${what}: nested at most ${DOC_DEPTH} levels`);
  if (Object.getOwnPropertySymbols(value).length > 0) throw new AtomError("input.invalid", `${what}: keys that are text`);
  const kind: unknown = Object.getPrototypeOf(value);
  // Everything a value has by a name, shown or not. One look: on a long list this is what a doc costs to take.
  const all = Object.getOwnPropertyNames(value).length;
  if (Array.isArray(value)) {
    if (kind !== Array.prototype) throw new AtomError("input.invalid", `${what}: plain lists only`);
    // A list has its items and its length, and nothing else. (An item that is missing is found below.)
    if (all !== value.length + 1) throw new AtomError("input.invalid", `${what}: a list of its items and nothing else`);
    for (let at = 0; at < value.length; at++) holdable(value[at], what, level + 1);
    return;
  }
  if (kind !== Object.prototype && kind !== null) throw new AtomError("input.invalid", `${what}: plain objects only`);
  const keys = Object.keys(value);
  // What a value has and does not show (a field that is not listed) would be dropped too.
  if (all !== keys.length) throw new AtomError("input.invalid", `${what}: only fields that are listed`);
  for (const key of keys) holdable((value as Record<string, unknown>)[key], what, level + 1);
}

/** R13: what was read back from JSON, which is plain data, is nested at most DOC_DEPTH levels. */
function nested(value: unknown, what: string, level: number): void {
  if (typeof value !== "object" || value === null) return;
  if (level > DOC_DEPTH) throw new AtomError("atom.too_large", `${what}: nested at most ${DOC_DEPTH} levels`);
  if (Array.isArray(value)) {
    for (let at = 0; at < value.length; at++) nested(value[at], what, level + 1);
    return;
  }
  for (const key in value) nested((value as Record<string, unknown>)[key], what, level + 1);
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

/**
 * C3, AG12: who an operation is by, as the store keeps it: `by` in the record (the user, or the
 * agent), the user an atom names (R1, R10: the agent's owner), the agent beside it, and of an
 * agent's change the user it acted for and who allowed it.
 */
export interface Maker {
  by: string;
  user: string;
  via: string | null;
  for: string | null;
  allowed_by: string | null;
}

/** C3: who asked, as an operation is given it: a user's id, or an agent with the user it acts for; `input.invalid` else. */
export function makerOf(by: unknown): Maker | null {
  if (by === undefined || by === null) return null;
  if (typeof by === "string") {
    const user = text(by, "by");
    return { by: user, user, via: null, for: null, allowed_by: null };
  }
  if (typeof by !== "object" || Array.isArray(by)) throw new AtomError("input.invalid", "by: a user's id, or { agent, for, allowed_by? }");
  const said = by as Record<string, unknown>;
  for (const key of Object.keys(said)) {
    if (key !== "agent" && key !== "for" && key !== "allowed_by") throw new AtomError("input.invalid", "by: a user's id, or { agent, for, allowed_by? }");
  }
  const agent = text(said.agent, "by.agent");
  const user = text(said.for, "by.for");
  const allowed = said.allowed_by === undefined ? null : text(said.allowed_by, "by.allowed_by");
  return { by: agent, user, via: agent, for: user, allowed_by: allowed };
}

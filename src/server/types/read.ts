// A type as the store keeps it (T1, T2, T10): an `atom.type` right under `types`, read and
// asked whether it is well formed, alone; and the chain of what it extends.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Atom, Id, Json, JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";

export const TYPE = "atom.type";
/** T2: every type is an `atom`. */
export const BASE = "atom";
export const KINDS = ["string", "bool", "number", "object", "list"] as const;
/** T2: a chain has at most eight `extends`, `atom` not counted. */
export const CHAIN_AT_MOST = 8;
/** T10: what a type, or an atom for itself, may say. */
export const PATHS_AT_MOST = 100;
export const NAMES_AT_MOST = 100;
export const COUNT_AT_MOST = 1000;
export const TYPES_AT_MOST = 1000;
export const TYPE_BYTES_AT_MOST = 64 * 1024;
/** T10: the entries of `validations`, of a type or of an atom for itself. */
export const VALIDATIONS_AT_MOST = 10;

export interface PathRule {
  name: string;
  parts: string[];
  type: string;
  ref: boolean;
  optional: boolean;
  search?: boolean;
}

export interface Placing {
  childs: string[] | null;
  parents: string[] | null;
}

export interface TypeDef {
  name: string;
  atom: Atom;
  paths: PathRule[];
  extends: string | null;
  placing: Placing[];
  count: number | null;
}

/** What a written type or config is not, when it is not well formed; null when it is. */
export type Malformed = string | null;

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** T4: the parts of a path's name: each a key, not empty. */
export function partsOf(name: unknown): string[] | null {
  if (typeof name !== "string" || name === "") return null;
  const parts = name.split(".");
  return parts.every(part => part !== "") ? parts : null;
}

/**
 * T3, T10, SR4: the entries of `paths`, or what is wrong with them.
 * `searchMode`: `"none"` for an atom's own `config.paths` (any `search` refused); `"strict"` for
 * a written type (only boolean, only on `string` or `list` without `ref`); `"lenient"` for
 * reading pre-existing types from the store (ignores invalid `search` from earlier formats).
 */
export async function readPaths(
  value: unknown,
  kindOrType: (entry: { type: string; ref: boolean }) => boolean | Promise<boolean>,
  searchMode: "none" | "strict" | "lenient" = "none",
): Promise<PathRule[] | string> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return "paths: a list";
  if (value.length > PATHS_AT_MOST) return `paths: at most ${PATHS_AT_MOST}`;
  const rules: PathRule[] = [];
  for (const entry of value) {
    if (!isObject(entry)) return "paths: each an object";
    const parts = partsOf(entry.name);
    if (parts === null) return "paths: a name of keys joined by dots";
    if (typeof entry.type !== "string" || entry.type === "") return `paths: ${entry.name}: a type`;
    for (const flag of ["ref", "optional", "deferred"]) if (entry[flag] !== undefined && typeof entry[flag] !== "boolean") return `paths: ${entry.name}: ${flag} true or false`;
    const rule: PathRule = { name: String(entry.name), parts, type: entry.type, ref: entry.ref === true, optional: entry.optional === true };
    if (!(await kindOrType(rule))) return `paths: ${entry.name}: ${rule.ref ? "a type there is" : "a kind"}`;
    if (entry.search !== undefined) {
      if (searchMode === "none") return `paths: ${entry.name}: search is only for types`;
      if (searchMode === "strict") {
        if (typeof entry.search !== "boolean") return `paths: ${entry.name}: search true or false`;
        if (rule.ref || (rule.type !== "string" && rule.type !== "list")) return `paths: ${entry.name}: search only on string or list without ref`;
      }
      if (entry.search === true && !rule.ref && (rule.type === "string" || rule.type === "list")) rule.search = true;
    }
    rules.push(rule);
  }
  return rules;
}

function names(value: unknown, what: string): string[] | string {
  if (!Array.isArray(value)) return `${what}: a list`;
  if (value.length > NAMES_AT_MOST) return `${what}: at most ${NAMES_AT_MOST}`;
  const found: string[] = [];
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.name !== "string" || entry.name === "") return `${what}: each { name }`;
    found.push(entry.name);
  }
  return found;
}

/** T6, T7, T10: the entries of `validations`; for an atom that is not a type, `childs` only. */
export function readValidations(value: unknown, ofType: boolean): { placing: Placing[]; count: number | null; named: string[] } | string {
  if (value === undefined || value === null) return { placing: [], count: null, named: [] };
  if (!Array.isArray(value)) return "validations: a list";
  if (value.length > VALIDATIONS_AT_MOST) return `validations: at most ${VALIDATIONS_AT_MOST}`;
  const placing: Placing[] = [];
  const named: string[] = [];
  let count: number | null = null;
  for (const entry of value) {
    if (!isObject(entry)) return "validations: each an object";
    if (entry.type === "type") {
      if (!ofType && entry.parents !== undefined) return "validations: an atom says childs only";
      const childs = entry.childs === undefined ? null : names(entry.childs, "childs");
      const parents = entry.parents === undefined ? null : names(entry.parents, "parents");
      if (typeof childs === "string") return childs;
      if (typeof parents === "string") return parents;
      placing.push({ childs, parents });
      named.push(...(childs ?? []), ...(parents ?? []));
    } else if (entry.type === "count") {
      if (!ofType) return "validations: an atom says childs only";
      if (!Number.isInteger(entry.count) || (entry.count as number) < 1 || (entry.count as number) > COUNT_AT_MOST) return `validations: a count from 1 to ${COUNT_AT_MOST}`;
      if (entry.scope !== "global") return "validations: a count's scope is global";
      count = count === null ? (entry.count as number) : Math.min(count, entry.count as number);
    } else {
      return "validations: of type type or count";
    }
  }
  return { placing, count, named };
}

/** T10: whether a written type atom's doc and config fit. */
export function sizeOf(value: Json | undefined): number {
  return value === undefined || value === null ? 0 : Buffer.byteLength(JSON.stringify(value));
}

/**
 * T1, T10: a type atom read, asked whether it is well formed alone: its own entries, each name
 * it uses found once among the types (not whether those are well formed in turn). Null when
 * it is not one.
 */
export async function readType(kernel: KernelReader, types: Atom, atom: Atom): Promise<TypeDef | null> {
  if (atom.type !== TYPE || atom.parent_id !== types.id) return null;
  const read = await shapeOf(atom.doc, atom.config, name => typeThere(kernel, types, name), false);
  return typeof read === "string" ? null : { name: atom.name, atom, ...read };
}

/**
 * What one request has read of the types, so that each is read and parsed once however often
 * the request asks of it: a request asks of the types in one transaction, so they do not change
 * under it, and what it remembers goes when it ends.
 */
interface Memo {
  named: Map<string, TypeDef | null>;
  there: Map<string, boolean>;
  chains: Map<Id, TypeDef[]>;
  all: Atom[] | null;
}
const memos = new AsyncLocalStorage<{ kernel: KernelReader; memo: Memo }>();

function memoFor(kernel: KernelReader): Memo | undefined {
  const entry = memos.getStore();
  return entry?.kernel === kernel ? entry.memo : undefined;
}

/** Asks `work` with what is read of the types remembered for its length. */
export async function remembering<T>(kernel: KernelReader, work: () => T | Promise<T>): Promise<T> {
  if (memoFor(kernel) !== undefined) return await work();
  return await memos.run({ kernel, memo: { named: new Map(), there: new Map(), chains: new Map(), all: null } }, work);
}

/** T10: whether a type of this name is under `types`, found once for a request. */
export async function typeIsThere(kernel: KernelReader, name: string): Promise<boolean> {
  const types = await kernel.byUrn("types");
  return types !== null && (await typeThere(kernel, types, name));
}

async function typeThere(kernel: KernelReader, types: Atom, name: string): Promise<boolean> {
  const memo = memoFor(kernel);
  const known = memo?.there.get(name);
  if (known !== undefined) return known;
  const there = (await kernel.child(types.id, name))?.type === TYPE;
  memo?.there.set(name, there);
  return there;
}

/** T2, T7, T10: every type under `types`, read to the end of its pages (at most a thousand, T10). */
export async function allTypes(kernel: KernelReader): Promise<Atom[]> {
  const memo = memoFor(kernel);
  if (memo?.all) return memo.all;
  const types = await kernel.byUrn("types");
  const all: Atom[] = [];
  let after: string | undefined;
  if (types !== null) {
    do {
      const page = await kernel.children(types.id, { limit: TYPES_AT_MOST, after });
      all.push(...page.atoms.filter(atom => atom.type === TYPE));
      after = page.next ?? undefined;
    } while (after !== undefined && all.length < TYPES_AT_MOST * 2);
  }
  if (memo) memo.all = all;
  return all;
}

/** T10: what a type atom's doc and config say, or what is wrong with them; `exists` says whether a type is there. */
export async function shapeOf(
  doc: JsonObject,
  config: JsonObject | null,
  exists: (name: string) => boolean | Promise<boolean>,
  strictSearch = true,
): Promise<Omit<TypeDef, "name" | "atom"> | string> {
  if (sizeOf(doc) > TYPE_BYTES_AT_MOST || sizeOf(config) > TYPE_BYTES_AT_MOST) return `a type's doc and config are each at most ${TYPE_BYTES_AT_MOST} bytes`;
  const paths = await readPaths(doc.paths, rule => (rule.ref ? exists(rule.type) : (KINDS as readonly string[]).includes(rule.type)), strictSearch ? "strict" : "lenient");
  if (typeof paths === "string") return paths;
  const extended = doc.extends === undefined || doc.extends === null ? null : doc.extends;
  if (extended !== null && (typeof extended !== "string" || !(await exists(extended)))) return "extends: a type there is";
  const validations = readValidations(config?.validations, true);
  if (typeof validations === "string") return validations;
  for (const name of validations.named) {
    if (!(await exists(name))) return `validations: ${name} is no type`;
  }
  return { paths, extends: extended as string | null, placing: validations.placing, count: validations.count };
}

/** T1: the type named, if there is one: right under `types`, well formed. */
export async function typeNamed(kernel: KernelReader, name: string): Promise<TypeDef | null> {
  const memo = memoFor(kernel);
  if (memo?.named.has(name)) return memo.named.get(name)!;
  const types = await kernel.byUrn("types");
  const atom = types === null ? null : await kernel.child(types.id, name);
  const def = atom === null ? null : await readType(kernel, types!, atom);
  memo?.named.set(name, def);
  return def;
}

/**
 * T2: a type and what it extends, in order, ending where a type is not there, not well formed,
 * comes again, or past eight `extends`: what a type that is no type would add is not asked.
 */
export async function chainOf(kernel: KernelReader, first: TypeDef): Promise<TypeDef[]> {
  const memo = memoFor(kernel);
  const known = memo?.chains.get(first.atom.id);
  if (known) return known;
  const chain = [first];
  const seen = new Set<Id>([first.atom.id]);
  for (let at = first; at.extends !== null && chain.length <= CHAIN_AT_MOST; ) {
    const next = await typeNamed(kernel, at.extends);
    if (next === null || seen.has(next.atom.id)) break;
    chain.push(next);
    seen.add(next.atom.id);
    at = next;
  }
  memo?.chains.set(first.atom.id, chain);
  return chain;
}

/** T2, T5, T6: whether a type is, or extends, the one wanted; every type is an `atom`. */
export async function isA(kernel: KernelReader, type: string, wanted: string): Promise<boolean> {
  if (wanted === BASE || type === wanted) return true;
  const def = await typeNamed(kernel, type);
  return def !== null && (await chainOf(kernel, def)).some(link => link.name === wanted);
}

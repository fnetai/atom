// #309: Places of a caller limited to `scope.atoms` (the readable ones among `scope.atoms`,
// without those below another readable one), ordered by `(sortKey(name), name, id)`, and pure clipping of
// whole-atom responses so ancestor IDs above a caller's places are never told.

import { AtomError, NAME_LIMIT, PAGE_LIMIT, type Atom, type Id, type PageRequest } from "../../contract/model";
import type { KernelReader } from "../kernel/kernel";
import { asked } from "../kernel/rules";
import { compareCodePoints, compareNames, sortByName, sortKey } from "../shared/sort-key";
import type { Seen } from "./agents/seen";
import { within, type Asker } from "./asker";
import { out } from "./atoms";

/** Lightweight metadata record for a caller's place (no `doc`/`config` loaded). */
export interface PlaceRecord {
  id: Id;
  parent_id: Id | null;
  path: Id[];
  name: string;
  type: string;
  system: boolean;
}

/** Optional extra ban predicate (e.g. FL11 bans for MCP file tools, or `settings/sign-in` for MCP). */
export type PlaceBans = (place: PlaceRecord) => boolean | Promise<boolean>;

/** Short place record returned in lists (`GET /api/v1/roots`, MCP `atom_list_roots`). */
export interface PlaceItem {
  id: Id;
  name: string;
  type: string;
  path: [Id];
  place: true;
}

const PLACE_CURSOR_PREFIX = "pl2:";
const PLACE_CURSOR_MAX_LENGTH = 2_200;
const PLACE_ID_MAX_LENGTH = 12;

/** Natural, folded `(sortKey(name), name, id)` code-point order shared by every door and cursor over places. */
export function comparePlaces(a: Pick<PlaceRecord, "name" | "id">, b: Pick<PlaceRecord, "name" | "id">): number {
  return compareNames(a.name, b.name) || compareCodePoints(a.id, b.id);
}

/** True when the asker is bound to an explicit list of atoms (`scope.atoms !== null`). */
export function isPlaceScoped(asker: Asker): boolean {
  return asker.scope !== undefined && asker.scope.atoms !== null;
}

async function readableAmong(
  tx: KernelReader,
  asker: Asker,
  candidateIds: readonly Id[],
  bans?: PlaceBans,
): Promise<PlaceRecord[]> {
  const scope = asker.scope;
  if (scope === undefined || candidateIds.length === 0) return [];

  const uniqueIds = [...new Set(candidateIds)];
  const fetched: PlaceRecord[] = [];
  for (let i = 0; i < uniqueIds.length; i += PAGE_LIMIT) {
    const chunk = uniqueIds.slice(i, i + PAGE_LIMIT);
    const batch = await tx.places(chunk);
    for (const p of batch.values()) {
      fetched.push({
        id: p.id,
        parent_id: p.parent_id,
        path: p.path.split("/"),
        name: p.name,
        type: p.type,
        system: p.system !== 0,
      });
    }
  }
  if (fetched.length === 0) return [];

  const hidden = await out(tx);
  const signInId = asker.agent !== undefined ? ((await tx.placeByUrn("settings/sign-in"))?.id ?? null) : null;
  const perms = await tx.canMany(asker.user, ["atom.get"], fetched.map(a => a.id));
  const bound = new Map<Id, boolean>();

  const readable: PlaceRecord[] = [];
  for (const place of fetched) {
    if (await hidden.ofReach(place)) continue;
    if (signInId !== null && (place.id === signInId || place.path.includes(signInId))) continue;
    if (bans !== undefined && (await bans(place))) continue;
    if (perms.get(place.id)?.has("atom.get") !== true) continue;
    if (!(await within(tx, scope, "atom.get", place, bound))) continue;
    readable.push(place);
  }
  return readable;
}

/**
 * Resolves the maximal readable places of a caller with `scope.atoms !== null` using batched
 * `places` (doc-free) + `canMany` reads (never one by one). Always enforces W14 secret-folder
 * bans and MC8 `settings/sign-in` for agents, plus optional door-specific `bans`.
 * For `exact: true` tokens (app windows), each readable atom in `scope.atoms` stays its own
 * place because it opens nothing below it.
 * Callers with `scope.atoms === null` receive `[]` (callers should guard with `isPlaceScoped`).
 */
export async function placesOf(tx: KernelReader, asker: Asker, bans?: PlaceBans): Promise<PlaceRecord[]> {
  const scope = asker.scope;
  if (scope === undefined || scope.atoms === null || scope.atoms.length === 0) return [];

  const readable = await readableAmong(tx, asker, scope.atoms, bans);
  const maximal =
    scope.exact === true
      ? readable
      : (() => {
          const readableIds = new Set(readable.map(a => a.id));
          return readable.filter(atom => !atom.path.slice(0, -1).some(anc => readableIds.has(anc)));
        })();

  sortByName(maximal, p => p.name, p => p.id);
  return maximal;
}

/**
 * Resolves only the readable `scope.atoms` entries that appear along `paths`, avoiding a full
 * scan of `scope.atoms` on single-atom GETs and pages. Returns an empty set for `exact: true`
 * tokens because `fromItsPlace` always clips exact tokens to `[atom.id]`.
 */
export async function placesOnPaths(
  tx: KernelReader,
  asker: Asker,
  paths: readonly (readonly Id[])[],
  bans?: PlaceBans,
): Promise<ReadonlySet<Id>> {
  const scope = asker.scope;
  if (scope === undefined || scope.atoms === null || scope.atoms.length === 0 || scope.exact === true) {
    return new Set<Id>();
  }
  const scopeSet = new Set(scope.atoms);
  const candidates = new Set<Id>();
  for (const path of paths) {
    for (const id of path) {
      if (scopeSet.has(id)) candidates.add(id);
    }
  }
  if (candidates.size === 0) return new Set<Id>();
  const readable = await readableAmong(tx, asker, [...candidates], bans);
  return new Set(readable.map(a => a.id));
}

/**
 * Clips a whole-atom response to begin at the highest readable place in `placeIds`.
 * - For `exact: true` tokens, a place itself, or a reachable atom that lies below no readable
 *   place: `parent_id: null` and `path: [atom.id]` (null: nothing above it that the asker is told of).
 * - For a descendant below a place: `path` begins at that place; `parent_id` stays because
 *   the parent is that place or below it.
 * Pure helper; never called for `scope.atoms === null` callers.
 */
export function fromItsPlace<T extends Atom | Seen>(atom: T, placeIds: ReadonlySet<Id>, exact = false): T {
  if (exact) {
    if (atom.parent_id === null && atom.path.length === 1 && atom.path[0] === atom.id) return atom;
    return { ...atom, parent_id: null, path: [atom.id] };
  }
  const first = atom.path.findIndex(id => placeIds.has(id));
  if (first === -1 || first === atom.path.length - 1) {
    if (atom.parent_id === null && atom.path.length === 1 && atom.path[0] === atom.id) return atom;
    return { ...atom, parent_id: null, path: [atom.id] };
  }
  if (first === 0) return atom;
  return { ...atom, path: atom.path.slice(first) };
}

/** Short place record for list doors (`GET /api/v1/roots`, MCP `atom_list_roots`). */
export function placeItemOf(atom: Pick<PlaceRecord, "id" | "name" | "type">): PlaceItem {
  return { id: atom.id, name: atom.name, type: atom.type, path: [atom.id], place: true };
}

function encodePlaceCursor(place: Pick<PlaceRecord, "name" | "id">): string {
  return PLACE_CURSOR_PREFIX + Buffer.from(JSON.stringify([place.name, place.id]), "utf8").toString("base64url");
}

function decodePlaceCursor(raw: string): [string, Id] {
  if (raw.length > PLACE_CURSOR_MAX_LENGTH || !raw.startsWith(PLACE_CURSOR_PREFIX)) {
    throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
  }
  const encoded = raw.slice(PLACE_CURSOR_PREFIX.length);
  if (encoded.length === 0 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") {
      throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
    }
    const [name, id] = parsed as [string, string];
    if (
      name.length === 0 ||
      name.includes("\u0000") ||
      !name.isWellFormed() ||
      Buffer.byteLength(name, "utf8") > NAME_LIMIT ||
      id.length === 0 ||
      id.length > PLACE_ID_MAX_LENGTH
    ) {
      throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
    }
    return [name, id];
  } catch (error) {
    if (error instanceof AtomError) throw error;
    throw new AtomError("page.invalid", "after: not a mark that Atom gave for this list");
  }
}

/**
 * Paginates an already-sorted (`comparePlaces`) list of places purely from those places.
 * Never reads roots, so `next` depends on the caller's places alone.
 */
export function paginatePlaces<T extends Pick<PlaceRecord, "name" | "id">>(
  places: readonly T[],
  page?: PageRequest,
): { places: T[]; next: string | null } {
  const { after, limit } = asked(page);
  let start = 0;
  if (after !== null) {
    const [cursorName, cursorId] = decodePlaceCursor(after);
    const cursorKey = sortKey(cursorName);
    while (start < places.length) {
      const p = places[start]!;
      const cmp =
        compareCodePoints(sortKey(p.name), cursorKey) ||
        compareCodePoints(p.name, cursorName) ||
        compareCodePoints(p.id, cursorId);
      if (cmp > 0) break;
      start++;
    }
  }
  const slice = places.slice(start, start + limit);
  const hasMore = start + limit < places.length;
  const next = hasMore && slice.length > 0 ? encodePlaceCursor(slice[slice.length - 1]!) : null;
  return { places: slice, next };
}

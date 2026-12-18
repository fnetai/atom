// G11 to G14: reading asks `atom.get` on the entry: its versions are got with it (G9). An
// entry answers its versions, the highest first; a version is read by its number, or as the
// highest that satisfies a range.

import { AtomError, PAGE_BYTES, type Atom, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable } from "../atoms";
import { answer, type Handler, type Params } from "../serve";
import { namedBy, type Registry } from "./asked";
import { heldBy, placeOf } from "./places";
import { readRange, satisfies } from "./ranges";
import { runsOf } from "./runs";
import { readRunRoles } from "../runs/roles";
import { shownRunSecrets } from "../vault/bindings";
import { canSeeRunRoles, canSeeRunSecrets, shownEntry, shownScope, shownVersion, shownWhole } from "./shown";
import { order, readVersion } from "./versions";

/** G13: a page of versions has 20 unless said, and at most 100. */
export const VERSIONS_PAGE = 20;
export const VERSIONS_PAGE_LIMIT = 100;

/** G13: `?limit=` and `?after=`. */
function pageOf(req: Request): { limit: number; after: ReturnType<typeof readVersion> } {
  const query = new URL(req.url).searchParams;
  const limit = query.get("limit");
  const after = query.get("after");
  if (limit !== null && (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > VERSIONS_PAGE_LIMIT)) throw new AtomError("input.invalid", `limit: 1 to ${VERSIONS_PAGE_LIMIT}`);
  const below = after === null ? null : readVersion(after);
  if (after !== null && below === null) throw new AtomError("input.invalid", "after: a version");
  return { limit: limit === null ? VERSIONS_PAGE : Number(limit), after: below };
}

/**
 * G11, W3: the entry a request names, which the one who asks may get, with its scope. One
 * that is not there costs the asking that one that is there costs.
 */
async function entryOf(kernel: KernelReader, asker: Asker, params: Params): Promise<{ scope: Atom; entry: Atom }> {
  const { scope, name } = namedBy(params);
  const place = await placeOf(kernel, scope, name);
  const entry = await readable(kernel, asker, place.entry);
  if (entry === null) throw new AtomError("atom.not_found");
  return { scope: place.scope!, entry };
}

/** H19: what a version adds to a page: the bytes of its doc. */
function weight(version: Atom): number {
  return Buffer.byteLength(JSON.stringify(version.doc));
}

/** G13: the versions of an entry, the highest first, a page at a time: only those of the page are read. */
async function listed(kernel: KernelReader, asker: Asker, scope: Atom, entry: Atom, page: ReturnType<typeof pageOf>): Promise<Response> {
  const held = await heldBy(kernel, entry.id);
  const versions: JsonObject[] = [];
  let next: string | null = null;
  let bytes = 0;
  for (const { name, version } of held.versions) {
    if (page.after !== null && order(version, page.after) >= 0) continue;
    // The page has as many as were asked for, and this one, unread, shows there is more below it.
    if (versions.length === page.limit) {
      next = versions.at(-1)!.version as string;
      break;
    }
    const atom = await kernel.child(entry.id, name);
    if (atom === null) continue;
    // H19: it would not fit the page: it is the one version read that is not given.
    if (versions.length > 0 && bytes + weight(atom) > PAGE_BYTES) {
      next = versions.at(-1)!.version as string;
      break;
    }
    bytes += weight(atom);
    const runs = held.runs.has(name) ? ((await runsOf(kernel, entry.id, name))?.runs ?? null) : null;
    const runRoles = runs !== null && (await canSeeRunRoles(kernel, asker, atom)) ? await readRunRoles(kernel, entry.id, name) : null;
    const runSecrets = runs !== null && (await canSeeRunSecrets(kernel, asker)) ? await shownRunSecrets(kernel, entry.id, name) : null;
    versions.push(shownVersion(atom, { yanked: held.yanked.has(name), withdrawn: held.withdrawn.has(name), runs, runRoles, runSecrets }));
  }
  return answer({ scope: await shownScope(kernel, asker, scope), entry: shownEntry(entry), versions, next });
}

/** `GET /api/v1/registry/@scope/name`: `{ scope, entry, versions, next }`. */
export function seeEntry(at: Registry): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    namedBy(params);
    const page = pageOf(req);
    return await at.kernel.reading(async tx => {
      const { scope, entry } = await entryOf(tx, asker, params);
      return await listed(tx, asker, scope, entry, page);
    });
  };
}

/**
 * G14: the version a number names, taken back or withdrawn or not; or the highest a range
 * gives that is neither. Which versions there are, and which are taken back or withdrawn,
 * is read from names alone: one version is read, the one that is answered.
 */
async function found(kernel: KernelReader, entry: Atom, what: string): Promise<Atom> {
  let name: string | undefined = what;
  if (readVersion(what) === null) {
    const range = readRange(what)!;
    const held = await heldBy(kernel, entry.id);
    name = held.versions.find(({ name, version }) => satisfies(version, range) && !held.yanked.has(name) && !held.withdrawn.has(name))?.name;
  }
  const version = name === undefined ? null : await kernel.child(entry.id, name);
  if (version === null) throw new AtomError("atom.not_found");
  return version;
}

/** `GET /api/v1/registry/@scope/name/<version or range>`: `{ scope, entry, version }`. */
export function seeVersion(at: Registry): Handler {
  return async (req, params) => {
    const asker = await at.askerOf(req);
    namedBy(params);
    const what = params.what!;
    if (readVersion(what) === null && readRange(what) === null) throw new AtomError("input.invalid", "a version or a range");
    return await at.kernel.reading(async tx => {
      const { scope, entry } = await entryOf(tx, asker, params);
      return answer(await shownWhole(tx, asker, scope, entry, await found(tx, entry, what)));
    });
  };
}

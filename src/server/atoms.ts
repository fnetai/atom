// The requests about atoms that read (the-api.md): each asks the kernel whether the one who
// asks may (W2), answers what they may not see as not there (W3), refuses by name what they
// may see and not do (W4), and never reaches what is in the folders of signing in (W14).

import type { Atom, Id, PageAs, PageRequest } from "../../contract/model";
import type { Kernel, KernelReader, LightAtom, LightPageAs, ReadTx } from "../kernel/kernel";
import { may, within, type Asker } from "./asker";
import { answer, failure, type Params, type Routes } from "./serve";
import { type AgentReads } from "./agents/reads";
import { isActiveAdministrator } from "./activity/access";
import { type Seen, seenBy } from "./agents/seen";
import { fromItsPlace, isPlaceScoped, paginatePlaces, placeItemOf, placesOf, placesOnPaths } from "./places";
import { ListingGate, listingGateParams, withListingGate } from "./list-gate";

/** A35, W14: the folders whose content no request about atoms reaches, by their urns. */
/** G17, G21: and the registry's own record of uploads and archives. */
/** TR9: and what Atom keeps of each trigger's last firing. */
/** VT1: and the vault of secrets. */
/** AG1: and the agents, and their held calls. */
export const SECRET_FOLDERS = ["sign-in", "sessions", "tokens", "idps", "uploads", "archives", "firings", "runs", "vault", "agents", "held"] as const;

const GRANT_LIST = "atom.rbac";

/** Who asks a request: the guest until sign-in is built (A1). */
export type AskerOf = (req: Request) => Asker | Promise<Asker>;

export function atomRoutes(
  kernel: Kernel,
  askerOf: AskerOf,
  agentReads?: AgentReads,
  listGate: ListingGate = new ListingGate(),
): Routes {
  const asked = (work: (tx: ReadTx, asker: Asker, params: Params, req: Request) => Promise<Response>) => async (req: Request, params: Params) => {
    // W10: who asks is found first; then one reading: what was asked and what is answered
    // come from one state of the store.
    const asker = await askerOf(req);
    return await kernel.reading(tx => work(tx, asker, params, req));
  };
  const listedAsked = (work: (tx: ReadTx, asker: Asker, params: Params, req: Request) => Promise<Response>) => async (req: Request, params: Params) => {
    const asker = await askerOf(req);
    return await withListingGate(listGate, listingGateParams(asker, req), req.signal, () => kernel.reading(tx => work(tx, asker, params, req)));
  };

  return {
    "/api/v1/atoms/:id": { GET: asked(async (tx, asker, { id }) => await one(tx, asker, await tx.get(id!), agentReads)) },
    // W14: a child of what is out of reach is out of reach itself; the parent needs no look of its own.
    "/api/v1/atoms/:id/child/:name": { GET: asked(async (tx, asker, { id, name }) => await one(tx, asker, await tx.child(id!, name!), agentReads)) },
    "/api/v1/roots/:name": { GET: asked((tx, asker, { name }) => rootByName(tx, asker, name!, agentReads)) },
    "/api/v1/urn/:urn": { GET: asked(async (tx, asker, { urn }) => await one(tx, asker, await tx.byUrn(urn!), agentReads)) },
    "/api/v1/atoms/:id/children": { GET: listedAsked((tx, asker, { id }, req) => children(tx, asker, id!, req, agentReads)) },
    "/api/v1/roots": { GET: listedAsked((tx, asker, _, req) => roots(tx, asker, req, agentReads)) },
    "/api/v1/atoms/:id/subtree": { GET: listedAsked((tx, asker, { id }, req) => subtree(tx, asker, id!, req, agentReads)) },
    "/api/v1/atoms/:id/can/:permission": { GET: asked((tx, asker, { id, permission }) => can(tx, asker, id!, permission!)) },
  };
}

/** W8: an atom is answered with its revision as its ETag. */
export function shown(atom: Atom | Seen, status = 200): Response {
  return answer(atom, status, { ETag: `"${atom.revision}"` });
}

async function resolvePlaceIdsForPaths(
  kernel: KernelReader,
  asker: Asker,
  paths: readonly (readonly Id[])[],
): Promise<ReadonlySet<Id> | null> {
  if (!isPlaceScoped(asker)) return null;
  return await placesOnPaths(kernel, asker, paths);
}

/** W8, AG12: an atom answered to the one who asks, saying of an agent that wrote it what they may know. */
export async function shownTo(
  kernel: KernelReader,
  asker: Asker,
  atom: Atom,
  status = 200,
  placeIds?: ReadonlySet<Id> | null,
): Promise<Response> {
  const seen = await seenBy(kernel, asker, atom);
  if (!isPlaceScoped(asker)) return shown(seen, status);
  const ids = placeIds === undefined ? await resolvePlaceIdsForPaths(kernel, asker, [atom.path]) : placeIds;
  return shown(ids === null ? seen : fromItsPlace(seen, ids, asker.scope?.exact === true), status);
}

/**
 * W3, W14: an atom the one who asks may read, and that a request may name; else null. An
 * atom that is not there costs the same asking as one that is (the folders looked up, a
 * permission asked), so that how long the answer takes says as little as the answer.
 */
export async function readable(kernel: KernelReader, asker: Asker, atom: Atom | null): Promise<Atom | null> {
  const hidden = await out(kernel);
  const asked = atom ?? (await kernel.byUrn("system"));
  const allowed = asked !== null && (await may(kernel, asker, "atom.get", asked.id));
  if (atom === null || (await hidden.ofReach(atom))) return null;
  // AG3, MC8: `settings/sign-in` is not there to an agent, on any door.
  if (asker.agent !== undefined) {
    const signIn = await kernel.placeByUrn("settings/sign-in");
    if (signIn !== null && atom.path.includes(signIn.id)) return null;
  }
  return allowed ? atom : null;
}

async function one(kernel: KernelReader, asker: Asker, atom: Atom | null, agentReads?: AgentReads): Promise<Response> {
  const found = await readable(kernel, asker, atom);
  if (found === null) return failure("atom.not_found");
  const placeIds = await resolvePlaceIdsForPaths(kernel, asker, [found.path]);
  agentReads?.record(asker);
  return await shownTo(kernel, asker, found, 200, placeIds);
}

async function rootByName(kernel: KernelReader, asker: Asker, name: string, agentReads?: AgentReads): Promise<Response> {
  if (!isPlaceScoped(asker)) {
    return await one(kernel, asker, await kernel.child(null, name), agentReads);
  }
  const places = await placesOf(kernel, asker);
  const matches = places.filter(p => p.name === name);
  if (matches.length === 0) return failure("atom.not_found");
  if (matches.length > 1) return failure("input.invalid", {}, { hint: "ambiguous root path; address by id" });
  const whole = await kernel.get(matches[0]!.id);
  if (whole === null) return failure("atom.not_found");
  const placeIds = new Set(places.map(p => p.id));
  agentReads?.record(asker);
  return await shownTo(kernel, asker, whole, 200, placeIds);
}

/**
 * W7: an atom on which the one who asks holds `atom.list` and not `atom.get` is its id, its
 * name and its type. A33: with a token, an atom is listed only when the token may list it and
 * every atom between it and the atom asked about (`top`, null for the roots), and shown whole
 * only when the token may also read it.
 */
async function listed(page: PageAs, kernel: KernelReader, asker: Asker, top: Id | null, agentReads?: AgentReads): Promise<Response> {
  const hidden = await out(kernel);
  const scope = asker.scope;
  const lists = new Map<Id, boolean>();
  const bound = new Map<Id, boolean>();
  const listable = async (atom: Atom): Promise<boolean> => {
    if (scope === undefined || atom.id === top) return true;
    const known = lists.get(atom.id);
    if (known !== undefined) return known;
    const parent = atom.parent_id === null || atom.parent_id === top ? null : await kernel.get(atom.parent_id);
    const yes = (await within(kernel, scope, "atom.list", atom, bound)) && (parent === null || (await listable(parent)));
    lists.set(atom.id, yes);
    return yes;
  };
  const atoms: unknown[] = [];
  const admin: { known?: boolean } = {};
  const placeIds = await resolvePlaceIdsForPaths(kernel, asker, page.atoms.map(a => a.path));
  // AG3, MC8: `settings/sign-in` is in no list of an agent's.
  const signIn = asker.agent === undefined ? null : await kernel.placeByUrn("settings/sign-in");
  for (let i = 0; i < page.atoms.length; i++) {
    const atom = page.atoms[i]!;
    if ((await hidden.ofLists(atom)) || !(await listable(atom))) continue;
    if (signIn !== null && atom.path.includes(signIn.id)) continue;
    const whole = page.held![i] && (scope === undefined || (await within(kernel, scope, "atom.get", atom, bound)));
    if (whole) {
      const seen = await seenBy(kernel, asker, atom, admin);
      atoms.push(placeIds === null ? seen : fromItsPlace(seen, placeIds, scope?.exact === true));
    } else {
      atoms.push({ id: atom.id, name: atom.name, type: atom.type });
    }
  }
  agentReads?.record(asker);
  return answer({ atoms, next: page.next });
}

/** The parent of a list, or the atom of a subtree: it has to be readable, and listable. */
async function listable(kernel: KernelReader, asker: Asker, id: Id): Promise<Response | null> {
  if ((await readable(kernel, asker, await kernel.get(id))) === null) return failure("atom.not_found");
  // W4: what may be seen and not done is refused by name.
  if (!(await may(kernel, asker, "atom.list", id))) return failure("permission.denied", {}, { permission: "atom.list" });
  return null;
}

/** #297: lightweight listing reading zero `doc`/`config` columns (`?fields=light`). */
async function listedLight(page: LightPageAs, kernel: KernelReader, asker: Asker, top: Id | null, agentReads?: AgentReads): Promise<Response> {
  const hidden = await out(kernel);
  const scope = asker.scope;
  const lists = new Map<Id, boolean>();
  const bound = new Map<Id, boolean>();
  const listableItem = async (atom: Pick<LightAtom, "id" | "parent_id" | "path" | "system">): Promise<boolean> => {
    if (scope === undefined || atom.id === top) return true;
    const known = lists.get(atom.id);
    if (known !== undefined) return known;
    const parentPlace = atom.parent_id === null || atom.parent_id === top ? null : await kernel.place(atom.parent_id);
    const parent =
      parentPlace === null
        ? null
        : { id: parentPlace.id, parent_id: parentPlace.parent_id, path: parentPlace.path.split("/"), system: parentPlace.system !== 0 };
    const yes = (await within(kernel, scope, "atom.list", atom, bound)) && (parent === null || (await listableItem(parent)));
    lists.set(atom.id, yes);
    return yes;
  };
  const atoms: unknown[] = [];
  let adminKnown: boolean | undefined;
  const isAdmin = async (): Promise<boolean> => (adminKnown ??= await isActiveAdministrator(kernel, asker));
  const signIn = asker.agent === undefined ? null : await kernel.placeByUrn("settings/sign-in");
  for (let i = 0; i < page.atoms.length; i++) {
    const atom = page.atoms[i]!;
    if ((await hidden.ofLists(atom)) || !(await listableItem(atom))) continue;
    if (signIn !== null && atom.path.includes(signIn.id)) continue;
    const whole = page.held![i] && (scope === undefined || (await within(kernel, scope, "atom.get", atom, bound)));
    if (!whole) {
      atoms.push({ id: atom.id, name: atom.name, type: atom.type });
      continue;
    }
    const outItem: Record<string, unknown> = {
      id: atom.id,
      name: atom.name,
      type: atom.type,
      system: atom.system,
      urn: atom.urn,
      updated_at: atom.updated_at,
      updated_by: atom.updated_by,
    };
    if (atom.updated_via !== undefined) {
      // AG12: reveal agent ID only to the non-agent owner or an active administrator; everyone else (agents included) sees `true`.
      const own = asker.agent === undefined && asker.how !== "guest" && atom.updated_by === asker.user;
      const reveal = own || (await isAdmin());
      outItem.updated_via = reveal ? atom.updated_via : true;
    }
    atoms.push(outItem);
  }
  agentReads?.record(asker);
  return answer({ atoms, next: page.next });
}

/** #297: validates optional `?fields=` query parameter (`null` = full, `"light"` = light, anything else = `400 input.invalid`). */
function fieldsOf(req: Request): "full" | "light" | "invalid" {
  const fields = new URL(req.url).searchParams.get("fields");
  if (fields === null) return "full";
  if (fields === "light") return "light";
  return "invalid";
}

async function children(kernel: KernelReader, asker: Asker, id: Id, req: Request, agentReads?: AgentReads): Promise<Response> {
  const mode = fieldsOf(req);
  if (mode === "invalid") return failure("input.invalid");
  const refused = await listable(kernel, asker, id);
  if (refused !== null) return refused;
  if (mode === "light") {
    return await listedLight(await kernel.childrenAsLight(asker.user, "atom.list", id, pageOf(req), "atom.get"), kernel, asker, id, agentReads);
  }
  return await listed(await kernel.childrenAs(asker.user, "atom.list", id, pageOf(req), "atom.get"), kernel, asker, id, agentReads);
}

async function roots(kernel: KernelReader, asker: Asker, req: Request, agentReads?: AgentReads): Promise<Response> {
  const mode = fieldsOf(req);
  if (mode === "invalid") return failure("input.invalid");
  if (isPlaceScoped(asker)) {
    const places = await placesOf(kernel, asker);
    const page = paginatePlaces(places, pageOf(req));
    agentReads?.record(asker);
    return answer({ atoms: page.places.map(placeItemOf), next: page.next });
  }
  if (mode === "light") {
    return await listedLight(await kernel.childrenAsLight(asker.user, "atom.list", null, pageOf(req), "atom.get"), kernel, asker, null, agentReads);
  }
  return await listed(await kernel.childrenAs(asker.user, "atom.list", null, pageOf(req), "atom.get"), kernel, asker, null, agentReads);
}

async function subtree(kernel: KernelReader, asker: Asker, id: Id, req: Request, agentReads?: AgentReads): Promise<Response> {
  const refused = await listable(kernel, asker, id);
  if (refused !== null) return refused;
  // W7, P23: the folders of signing in are shown where they lie, closed: nothing in them is
  // read, so neither a page's length nor its time says what is there.
  const closing: Id[] = [];
  for (const urn of SECRET_FOLDERS) {
    const folder = await kernel.byUrn(urn);
    if (folder !== null) closing.push(folder.id);
  }
  return await listed(await kernel.subtreeAs(asker.user, "atom.list", id, pageOf(req), "atom.get", closing), kernel, asker, id, agentReads);
}

async function can(kernel: KernelReader, asker: Asker, id: Id, permission: string): Promise<Response> {
  if ((await readable(kernel, asker, await kernel.get(id))) === null) return failure("atom.not_found");
  // An unknown permission is permission.unknown, from the kernel (P8).
  return answer({ permission, held: await may(kernel, asker, permission, id) });
}


/** W7: `?limit=` and `?after=` are the page request of the model. What they cannot be, the kernel refuses (page.invalid). */
function pageOf(req: Request): PageRequest {
  const query = new URL(req.url).searchParams;
  const page: PageRequest = {};
  const limit = query.get("limit");
  const after = query.get("after");
  if (limit !== null) page.limit = /^\d{1,9}$/.test(limit) ? Number(limit) : Number.NaN;
  if (after !== null) page.after = after;
  return page;
}

/**
 * W14, W7: the folders of signing in, as they are now. What is at or below one is out of
 * reach of a request about atoms; what is in one is in no list. A grant list named for such
 * an atom, and what is in it, is the same.
 */
export async function out(kernel: KernelReader) {
  const byUrn = await kernel.placesByUrn([...SECRET_FOLDERS, "rbac"]);
  const folders: Id[] = [];
  for (const urn of SECRET_FOLDERS) {
    const found = byUrn.get(urn);
    if (found !== undefined) folders.push(found.id);
  }
  const lists = byUrn.get("rbac")?.id ?? null;
  type OutAtom = { id: Id; path: Id[]; type: string; name: string };
  const governedSecret = async (atom: OutAtom): Promise<boolean> => {
    // A grant list lies directly under `rbac`, and a grant in a list: the list is the next on the path.
    if (lists === null) return false;
    const at = atom.path.indexOf(lists);
    if (at === -1 || at + 1 >= atom.path.length) return false;
    const listPlace = atom.path[at + 1] === atom.id ? atom : await kernel.place(atom.path[at + 1]!);
    if (listPlace === null || listPlace.type !== GRANT_LIST) return false;
    const governed = await kernel.place(listPlace.name);
    if (governed === null) return false;
    const govPath = governed.path.split("/");
    return folders.some(folder => govPath.includes(folder));
  };
  return {
    ofReach: async (atom: OutAtom) => folders.some(folder => atom.path.includes(folder)) || (await governedSecret(atom)),
    ofLists: async (atom: OutAtom) => folders.some(folder => atom.path.includes(folder) && atom.id !== folder) || (await governedSecret(atom)),
  };
}

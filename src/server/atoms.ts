// The requests about atoms that read (the-api.md): each asks the kernel whether the one who
// asks may (W2), answers what they may not see as not there (W3), refuses by name what they
// may see and not do (W4), and never reaches what is in the folders of signing in (W14).

import type { Atom, Id, PageAs, PageRequest } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { may, within, type Asker } from "./asker";
import { answer, failure, type Params, type Routes } from "./serve";

/** A35, W14: the folders whose content no request about atoms reaches, by their urns. */
/** G17, G21: and the registry's own record of uploads and archives. */
/** TR9: and what Atom keeps of each trigger's last firing. */
/** VT1: and the vault of secrets. */
export const SECRET_FOLDERS = ["sign-in", "sessions", "tokens", "idps", "uploads", "archives", "firings", "runs", "vault"] as const;

const GRANT_LIST = "atom.rbac";

/** Who asks a request: the guest until sign-in is built (A1). */
export type AskerOf = (req: Request) => Asker;

export function atomRoutes(kernel: Kernel, askerOf: AskerOf): Routes {
  const asked = (work: (asker: Asker, params: Params, req: Request) => Response) => (req: Request, params: Params) => {
    // W10: who asks is found first; then one reading: what was asked and what is answered
    // come from one state of the store.
    const asker = askerOf(req);
    return kernel.reading(() => work(asker, params, req));
  };

  return {
    "/api/v1/atoms/:id": { GET: asked((asker, { id }) => one(kernel, asker, kernel.get(id!))) },
    // W14: a child of what is out of reach is out of reach itself; the parent needs no look of its own.
    "/api/v1/atoms/:id/child/:name": { GET: asked((asker, { id, name }) => one(kernel, asker, kernel.child(id!, name!))) },
    "/api/v1/roots/:name": { GET: asked((asker, { name }) => one(kernel, asker, kernel.child(null, name!))) },
    "/api/v1/urn/:urn": { GET: asked((asker, { urn }) => one(kernel, asker, kernel.byUrn(urn!))) },
    "/api/v1/atoms/:id/children": { GET: asked((asker, { id }, req) => children(kernel, asker, id!, req)) },
    "/api/v1/roots": { GET: asked((asker, _, req) => roots(kernel, asker, req)) },
    "/api/v1/atoms/:id/subtree": { GET: asked((asker, { id }, req) => subtree(kernel, asker, id!, req)) },
    "/api/v1/atoms/:id/can/:permission": { GET: asked((asker, { id, permission }) => can(kernel, asker, id!, permission!)) },
  };
}

/** W8: an atom is answered with its revision as its ETag. */
export function shown(atom: Atom, status = 200): Response {
  return answer(atom, status, { ETag: `"${atom.revision}"` });
}

/**
 * W3, W14: an atom the one who asks may read, and that a request may name; else null. An
 * atom that is not there costs the same asking as one that is (the folders looked up, a
 * permission asked), so that how long the answer takes says as little as the answer.
 */
export function readable(kernel: Kernel, asker: Asker, atom: Atom | null): Atom | null {
  const hidden = out(kernel);
  const asked = atom ?? kernel.byUrn("system");
  const allowed = asked !== null && may(kernel, asker, "atom.get", asked.id);
  if (atom === null || hidden.ofReach(atom)) return null;
  return allowed ? atom : null;
}

function one(kernel: Kernel, asker: Asker, atom: Atom | null): Response {
  const found = readable(kernel, asker, atom);
  return found === null ? failure("atom.not_found") : shown(found);
}

/**
 * W7: an atom on which the one who asks holds `atom.list` and not `atom.get` is its id, its
 * name and its type. A33: with a token, an atom is listed only when the token may list it and
 * every atom between it and the atom asked about (`top`, null for the roots), and shown whole
 * only when the token may also read it.
 */
function listed(page: PageAs, kernel: Kernel, asker: Asker, top: Id | null): Response {
  const hidden = out(kernel);
  const scope = asker.scope;
  const lists = new Map<Id, boolean>();
  const bound = new Map<Id, boolean>();
  const listable = (atom: Atom): boolean => {
    if (scope === undefined || atom.id === top) return true;
    const known = lists.get(atom.id);
    if (known !== undefined) return known;
    const parent = atom.parent_id === null || atom.parent_id === top ? null : kernel.get(atom.parent_id);
    const yes = within(kernel, scope, "atom.list", atom, bound) && (parent === null || listable(parent));
    lists.set(atom.id, yes);
    return yes;
  };
  const atoms = page.atoms.flatMap((atom, i) => {
    if (hidden.ofLists(atom) || !listable(atom)) return [];
    const whole = page.held![i] && (scope === undefined || within(kernel, scope, "atom.get", atom, bound));
    return [whole ? atom : { id: atom.id, name: atom.name, type: atom.type }];
  });
  return answer({ atoms, next: page.next });
}

/** The parent of a list, or the atom of a subtree: it has to be readable, and listable. */
function listable(kernel: Kernel, asker: Asker, id: Id): Response | null {
  if (readable(kernel, asker, kernel.get(id)) === null) return failure("atom.not_found");
  // W4: what may be seen and not done is refused by name.
  if (!may(kernel, asker, "atom.list", id)) return failure("permission.denied", {}, { permission: "atom.list" });
  return null;
}

function children(kernel: Kernel, asker: Asker, id: Id, req: Request): Response {
  const refused = listable(kernel, asker, id);
  if (refused !== null) return refused;
  return listed(kernel.childrenAs(asker.user, "atom.list", id, pageOf(req), "atom.get"), kernel, asker, id);
}

function roots(kernel: Kernel, asker: Asker, req: Request): Response {
  return listed(kernel.childrenAs(asker.user, "atom.list", null, pageOf(req), "atom.get"), kernel, asker, null);
}

function subtree(kernel: Kernel, asker: Asker, id: Id, req: Request): Response {
  const refused = listable(kernel, asker, id);
  if (refused !== null) return refused;
  // W7, P23: the folders of signing in are shown where they lie, closed: nothing in them is
  // read, so neither a page's length nor its time says what is there.
  const closing = SECRET_FOLDERS.map(urn => kernel.byUrn(urn)?.id).filter((folder): folder is Id => folder !== undefined);
  return listed(kernel.subtreeAs(asker.user, "atom.list", id, pageOf(req), "atom.get", closing), kernel, asker, id);
}

function can(kernel: Kernel, asker: Asker, id: Id, permission: string): Response {
  if (readable(kernel, asker, kernel.get(id)) === null) return failure("atom.not_found");
  // An unknown permission is permission.unknown, from the kernel (P8).
  return answer({ permission, held: may(kernel, asker, permission, id) });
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
export function out(kernel: Kernel) {
  const folders = SECRET_FOLDERS.map(urn => kernel.byUrn(urn)?.id).filter((id): id is Id => id !== undefined);
  const lists = kernel.byUrn("rbac")?.id ?? null;
  const governedSecret = (atom: Atom): boolean => {
    // A grant list lies directly under `rbac`, and a grant in a list: the list is the next on the path.
    if (lists === null) return false;
    const at = atom.path.indexOf(lists);
    if (at === -1 || at + 1 >= atom.path.length) return false;
    const list = atom.path[at + 1] === atom.id ? atom : kernel.get(atom.path[at + 1]!);
    if (list === null || list.type !== GRANT_LIST) return false;
    const governed = kernel.get(list.name);
    return governed !== null && folders.some(folder => governed.path.includes(folder));
  };
  return {
    ofReach: (atom: Atom) => folders.some(folder => atom.path.includes(folder)) || governedSecret(atom),
    ofLists: (atom: Atom) => folders.some(folder => atom.path.includes(folder) && atom.id !== folder) || governedSecret(atom),
  };
}

// The requests about atoms that change something (the-api.md): create, update, move,
// remove. Each asks, in the transaction that changes, whether the one who asks may (W2), on
// every atom it names; answers what they may not see as not there (W3); refuses by name what
// they may see and not do (W4); and keeps what Atom keeps whoever asks (W16 to W18, W21,
// A3, A49).

import { AtomError, type Atom, type AtomChange, type Id, type JsonObject, type NewAtom } from "../../contract/model";
import { LOOK_AT_MOST, type Kernel } from "../kernel/kernel";
import { may, type Asker } from "./asker";
import { endAllOf, forgetUser, isAdministrator } from "./store/users";
import { out, readable, shown, type AskerOf } from "./atoms";
import { answer, failure, STATUS, type Params, type Routes } from "./serve";
import { typesOnCreate, typesOnMove, typesOnRemove, typesOnUpdate } from "./types/check";
import { TypeRefusal } from "./types/refusal";
import { keptType } from "./types/written";
import { keptGrant, keptInRegistry, keptList } from "./registry/kept";
import { AddressRefusal } from "./gateway/refusal";
import { addressAsLeft, type Gateway } from "./gateway/written";
import { AppRefusal } from "./apps/refusal";
import { TriggerRefusal } from "./triggers/refusal";
import { triggerAsLeft } from "./triggers/written";
import { VaultRefusal } from "./vault/refusal";
import { readConfig, readDoc } from "../kernel/rules";

/** W9: a body about an atom, and any other. */
export const ATOM_BODY_LIMIT = 2.5 * 1024 * 1024;
export const OTHER_BODY_LIMIT = 64 * 1024;

/** A remove with this many atoms with a grant list of their own below it, or more, is refused (the-api.md). */
export const REMOVE_AT_MOST = LOOK_AT_MOST;

const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";
const GRANT_TO_GROUP = "atom.rbac.group";
const USER = "atom.user";
const DIRECTORY = "atom.user.directory";
const MEMBER = "atom.group.member";

/** W17: the folders of the seed, and what the administrators rest on, by their urns. */
export const KEPT = [
  "system", "users", "groups", "roles", "permissions", "rbac", "types", "services", "apps", "userdirs", "settings",
  // A34, A44: which ways are on, and the numbers of sessions: changed in place, never moved or removed.
  "settings/sign-in",
  "sign-in", "sessions", "tokens", "idps", "uploads", "archives",
  "group/administrators", "group/administrators/members", "role/owner",
  // A1 to A3 rest on these: who the guest is, who root is, and the groups of who is signed in.
  "user/guest", "user/root",
  "group/authenticated", "group/authenticated/members", "group/unauthenticated", "group/unauthenticated/members",
  // G22 keeps the registry's root; listed here, the grant list the seed gives it stays too.
  "registry",
  // GW16: and the gateway's, with its list.
  "gateway",
  // TR1, TR14: the root of the triggers, with its list, and what Atom keeps of their firings.
  "triggers", "firings",
  // RN3, RN19: where Atom keeps the runs that wait.
  "runs",
  // VT1, VT13: the vault of secrets.
  "vault",
  // OW9: recovery marks under system/recoveries.
  "recoveries",
] as const;

const SIGN_IN_SETTINGS = "settings/sign-in";

/** W18: the urns that name what Atom finds by them. */
export const ATOMS_URNS = ["type/", "role/", "group/", "user/", "permission/", "rbac/", "service/", "app/", "userdir/", "settings/", "session/", "token/", "passkey/", "idp/", "registry/", "run/", "frame/"] as const;

/** W11: what a change asked with a session carries against forgery; nothing to check by default. */
export type Guard = (req: Request, asker: Asker) => void;

export function changeRoutes(kernel: Kernel, askerOf: AskerOf, gateway: Gateway, guard: Guard = () => {}): Routes {
  const asking = (req: Request): Asker => {
    const asker = askerOf(req);
    guard(req, asker);
    return asker;
  };
  // W10: who asks is found first, whatever is asked; then what the request is.
  return {
    "/api/v1/atoms": {
      POST: async req => {
        const asker = asking(req);
        const body = await bodyOf(req, ATOM_BODY_LIMIT, "atom.too_large");
        return changing(kernel, asker, () => create(kernel, asker, gateway, body));
      },
    },
    "/api/v1/atoms/:id": {
      PATCH: async (req, { id }) => {
        const asker = asking(req);
        const body = await bodyOf(req, ATOM_BODY_LIMIT, "atom.too_large");
        return changing(kernel, asker, () => update(kernel, asker, gateway, id!, body, expected(req)));
      },
      DELETE: async (req, { id }) => {
        const asker = asking(req);
        return changing(kernel, asker, () => remove(kernel, asker, id!));
      },
    },
    "/api/v1/atoms/:id/move": {
      POST: async (req, { id }) => {
        const asker = asking(req);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        return changing(kernel, asker, () => move(kernel, asker, gateway, id!, body));
      },
    },
  };
}

/**
 * One request, one transaction: what is asked and what is changed hold together. A refusal
 * leaves nothing changed. W4: `permission.denied` says the permission; W5: no other failure
 * says more than its name. A failure of Atom's own goes on to be logged.
 */
export function changing(kernel: Kernel, asker: Asker, work: () => Response): Response {
  try {
    // C3: what the request writes is by the one who asks.
    return kernel.transaction(work, asker.user);
  } catch (error) {
    if (!(error instanceof AtomError) || (STATUS[error.code] ?? 500) >= 500) throw error;
    if (error.code === "permission.denied") return failure("permission.denied", {}, { permission: error.about! });
    // T13: a type's refusal says the rule, and the field or the type that refused.
    if (error instanceof TypeRefusal) return failure(error.code, {}, error.said);
    // GW6: and the gateway's, the field of a host or an address that is wrong.
    if (error instanceof AddressRefusal) return failure(error.code, {}, error.said);
    // TR2, TR3: and a trigger's.
    if (error instanceof TriggerRefusal) return failure(error.code, {}, error.said);
    // SH5, SH6: and an app's.
    if (error instanceof AppRefusal) return failure(error.code, {}, error.said);
    // VT3, VT5: and the vault's (safe identifier fields only, never a value).
    if (error instanceof VaultRefusal) return failure(error.code, {}, error.said);
    return failure(error.code);
  }
}

// ---- What each request asks ----

function create(kernel: Kernel, asker: Asker, gateway: Gateway, body: JsonObject): Response {
  return shown(createAtom(kernel, asker, gateway, body), 201);
}

/** W2, W3, T8, C3: shared domain helper for REST `POST /api/v1/atoms` and MCP `atom_create` (MC5). */
export function createAtom(kernel: Kernel, asker: Asker, gateway: Gateway, body: JsonObject): Atom {
  const parent_id = body.parent_id === undefined ? null : body.parent_id;
  if (parent_id !== null && typeof parent_id !== "string") throw new AtomError("input.invalid", "parent_id");
  const doc = objectOf(body.doc, "doc");
  const urn = body.urn === undefined ? null : body.urn;
  checkUrn(urn);

  const lists = kernel.byUrn("rbac");
  const into = parent_id === null ? null : kernel.get(parent_id);
  const grants = into !== null && listOf(kernel, into) === into;

  // W3: what is named has to be seen; then what Atom keeps; then the permissions (W2).
  let at: Atom | null;
  const asks: [string, Atom][] = [];
  if (into !== null && lists !== null && into.id === lists.id) {
    // W16: a grant list is made for the atom it is named for, by who may share that atom:
    // `rbac` itself is nobody's to read, and holds grant lists and nothing else.
    at = into;
    const governed = need(kernel, asker, kernel.get(String(doc.name)));
    if (doc.type !== GRANT_LIST) throw new AtomError("grant.fixed", "under rbac, grant lists only");
    // G9: a version of the registry is got with its entry: it has no grant list of its own.
    keptList(kernel, governed);
    asks.push(["atom.share", governed]);
  } else if (grants) {
    // W16: a grant is made on the atom of its list, and gives no more than its maker holds there.
    at = reach(kernel, asker, into!);
    const governed = need(kernel, asker, kernel.get(into!.name));
    asks.push(["atom.share", governed], ...rolesOf(kernel, doc.role_id).map(permission => [permission, governed] as [string, Atom]));
  } else if (parent_id === null) {
    at = null;
    asks.push(["system.create", kernel.byUrn("system")!]);
  } else {
    at = need(kernel, asker, into);
    asks.push(["atom.create", at]);
  }
  // A new atom marked as a system atom asks for system.create on its parent too.
  if (doc.system === true) asks.push(["system.create", at ?? kernel.byUrn("system")!]);
  if (at !== null) keepsMembers(kernel, at, doc);
  // G22: what is at or below `registry` is made by the registry's own requests.
  keptInRegistry(kernel, into);
  // OW9: recovery marks under `recoveries` are written by recovery alone, never by atom requests.
  keptRecovery(kernel, into, doc.type);
  // A48: a user is made in `users`, and nowhere else.
  if (doc.type === USER && (at === null || at.id !== kernel.byUrn("users")?.id)) throw new AtomError("atom.kept", "a user is made in users");
  // A49: a grant in the list of a user's directory put away is the administrators' to make.
  if (grants && into !== null) keptPutAwayList(kernel, asker, into);
  // A48, A49: a user's directory is made with the user, by Atom, and by no request, anywhere.
  if (doc.type === DIRECTORY) throw new AtomError("atom.kept", "a user's directory is made with the user");
  for (const [permission, on] of asks) mayDo(kernel, asker, permission, on);
  // T12: what the types say, after the permissions and after the doc and the config are what R3, R13 and R14 ask.
  readDoc(doc);
  readConfig(body.config);
  typesOnCreate(kernel, into, doc, configOf(body.config));
  // GW6: a host or an address is asked what the gateway asks of it, with the types.
  addressAsLeft(kernel, asker, gateway, String(doc.type), doc);
  // TR4: and a trigger what TR2 to TR4 ask of it.
  triggerAsLeft(kernel, asker, String(doc.type), doc);

  const made = kernel.create({ parent_id, doc, config: body.config as NewAtom["config"], urn: urn as string | null }, asker.user);

  if (made.type === GRANT_LIST && lists !== null && made.parent_id === lists.id) administratorsIn(kernel, made, asker);
  if (made.type === USER && made.parent_id === kernel.byUrn("users")?.id) welcome(kernel, made, asker);
  return made;
}

function update(kernel: Kernel, asker: Asker, gateway: Gateway, id: Id, body: JsonObject, expecting: number | undefined): Response {
  return shown(updateAtom(kernel, asker, gateway, id, body, expecting));
}

/** W2, W3, W8, T8, C3: shared domain helper for REST `PATCH /api/v1/atoms/:id` and MCP `atom_update` (MC5). */
export function updateAtom(kernel: Kernel, asker: Asker, gateway: Gateway, id: Id, body: JsonObject, expecting: number | undefined): Atom {
  // W2: what the request is, first.
  const change: AtomChange = {};
  if (body.doc !== undefined) change.doc = objectOf(body.doc, "doc");
  if (body.config !== undefined) change.config = body.config as AtomChange["config"];
  if (body.urn !== undefined) {
    checkUrn(body.urn);
    change.urn = body.urn as string | null;
  }
  if (expecting !== undefined) change.expecting = expecting;
  const atom = reach(kernel, asker, kernel.get(id));

  const doc = change.doc;
  const renamed = doc !== undefined && doc.name !== atom.doc.name;
  const retyped = doc !== undefined && doc.type !== atom.doc.type;
  const remarked = doc !== undefined && (doc.system === true) !== atom.system;
  const reurned = change.urn !== undefined && (change.urn ?? null) !== (atom.urn ?? null);

  // A34: a user's name and whether it is off, and the settings of sign-in, change how someone signs in.
  if ((atom.type === USER && doc !== undefined && (renamed || (doc.off === true) !== (atom.doc.off === true))) || atom.urn === SIGN_IN_SETTINGS) bySession(asker);
  // W17, A44: the settings of sign-in are changed by their own request, with proof and its checks, not as an atom.
  if (atom.urn === SIGN_IN_SETTINGS) throw new AtomError("atom.kept", "settings/sign-in: changed by PUT /api/v1/sign-in/settings");
  // G22: what was published is changed by the registry's own requests. G9: a scope's maker keeps its grant.
  keptInRegistry(kernel, atom);
  // OW9: recovery marks under `recoveries` are never changed by atom requests.
  keptRecovery(kernel, atom, doc?.type);
  keptGrant(kernel, asker, atom, listOf(kernel, atom), false);
  fixedGrant(kernel, atom);
  keptOwnGrant(kernel, asker, atom);
  // A49: a user's directory keeps its type, for everyone: it is put away by a rename or a move, so that its list stays known as a directory's.
  if (retyped && (atom.type === DIRECTORY || doc!.type === DIRECTORY)) throw new AtomError("atom.kept", "a user's directory keeps its type, and nothing takes it");
  if (renamed || retyped) namedForItsUser(kernel, String(doc!.type), atom.parent_id, String(doc!.name), atom.id);
  if (renamed || retyped || remarked || reurned) {
    kept(kernel, asker, atom);
    keptMember(kernel, atom);
  }
  // T11: Atom's own types keep their name and type; `atom` and `atom.type` are not changed.
  keptType(atom, { renamed, retyped, changed: doc !== undefined || change.config !== undefined });
  // A48: nothing becomes a user, or stops being one, by a change of its type.
  if (retyped && (atom.type === USER || doc!.type === USER)) throw new AtomError("atom.kept", "a user is made in users");
  // W18: a urn that is Atom's is not taken off or changed either: so the directory of user/root keeps its own (A49).
  if (reurned && atom.urn !== null && reserved(atom.urn)) throw new AtomError("atom.kept", atom.urn);

  const list = listOf(kernel, atom);
  if (list !== null) {
    // W16: a grant list and its grants are changed by who may share the atom of the list; a
    // grant gives no more than the one who changes it holds there.
    const governed = need(kernel, asker, kernel.get(list.name));
    mayDo(kernel, asker, "atom.share", governed);
    if (list !== atom && doc !== undefined && (renamed || doc.role_id !== atom.doc.role_id)) {
      for (const permission of rolesOf(kernel, doc.role_id)) mayDo(kernel, asker, permission, governed);
    }
  } else {
    mayDo(kernel, asker, "atom.edit", atom);
  }
  // A5: a user's name, and whether it is off, only with system.edit on users.
  if (atom.type === USER && doc !== undefined && (renamed || (doc.off === true) !== (atom.doc.off === true))) {
    mayDo(kernel, asker, "system.edit", kernel.byUrn("users")!);
  }
  if (remarked) mayDo(kernel, asker, "system.create", atom.parent_id === null ? kernel.byUrn("system")! : kernel.get(atom.parent_id)!);
  // T8, T12: a change of the doc or the config is asked what the types say of the whole doc it then has.
  if (doc !== undefined || change.config !== undefined) {
    if (doc !== undefined) readDoc(doc);
    if (change.config !== undefined) readConfig(change.config);
    typesOnUpdate(kernel, atom, doc ?? atom.doc, change.config !== undefined ? configOf(change.config) : atom.config, change.config !== undefined);
  }
  // GW6, GW9: whoever changes a host or an address, in any part, answers for the whole of it from then on.
  addressAsLeft(kernel, asker, gateway, String((doc ?? atom.doc).type), doc ?? atom.doc);
  triggerAsLeft(kernel, asker, String((doc ?? atom.doc).type), doc ?? atom.doc);

  const changed = kernel.update(id, change, asker.user);
  // A4: switching a user off ends its sessions at once; switching it back on brings none back.
  if (atom.type === USER && changed.doc.off === true && atom.doc.off !== true) endAllOf(kernel, atom.id, "switched off");
  return changed;
}

function move(kernel: Kernel, asker: Asker, gateway: Gateway, id: Id, body: JsonObject): Response {
  return shown(moveAtom(kernel, asker, gateway, id, body));
}

/** W2, W3, P21, T8, C3: shared domain helper for REST `POST /api/v1/atoms/:id/move` and MCP `atom_move` (MC5). */
export function moveAtom(kernel: Kernel, asker: Asker, gateway: Gateway, id: Id, body: JsonObject): Atom {
  // W2: what the request is, first.
  const parent_id = body.parent_id === undefined ? null : body.parent_id;
  if (parent_id !== null && typeof parent_id !== "string") throw new AtomError("input.invalid", "parent_id");
  const atom = reach(kernel, asker, kernel.get(id));
  const to = place(kernel, asker, parent_id);

  kept(kernel, asker, atom);
  keptMember(kernel, atom);
  keptOwnGrant(kernel, asker, atom);
  namedForItsUser(kernel, atom.type, parent_id, atom.name, atom.id);
  keptType(atom, { moved: true });
  // G22: nothing is moved from the registry, or to it.
  keptInRegistry(kernel, atom);
  keptInRegistry(kernel, to);
  // OW9: nothing is moved from `recoveries`, or to it.
  keptRecovery(kernel, atom);
  keptRecovery(kernel, to);
  // A3: nothing comes into `authenticated` by a move either.
  const members = kernel.byUrn("group/authenticated/members");
  if (to !== null && members !== null && to.id === members.id) throw new AtomError("atom.kept", "a member of authenticated");
  // A48: a user stays in `users`. W16: under `rbac` there are grant lists only, and a list is never moved (P16).
  if (atom.type === USER) throw new AtomError("atom.kept", "a user is made in users");
  if (to !== null && to.id === kernel.byUrn("rbac")?.id) throw new AtomError("grant.fixed", "under rbac, grant lists only");
  fixedGrant(kernel, atom);
  mayDo(kernel, asker, "atom.delete", atom);
  mayDo(kernel, asker, to === null ? "system.create" : "atom.create", to ?? kernel.byUrn("system")!);
  // P21: what governs the atom changes when it has no grant list of its own and its new place is governed otherwise.
  const governs = kernel.governing(atom.id);
  if (governs !== atom.id && governs !== (to === null ? null : kernel.governing(to.id))) mayDo(kernel, asker, "atom.share", atom);
  // T8, T12: a move asks where the atom may lie.
  typesOnMove(kernel, atom, to);
  // GW6, GW9: a move is asked as a write: the mover is who the atom says wrote it last (R10).
  addressAsLeft(kernel, asker, gateway, atom.type, atom.doc);
  triggerAsLeft(kernel, asker, atom.type, atom.doc);

  return kernel.move(id, parent_id, asker.user);
}

function remove(kernel: Kernel, asker: Asker, id: Id): Response {
  return answer(removeAtom(kernel, asker, id));
}

/** W2, W3, W23, P22, T10, C3: shared domain helper for REST `DELETE /api/v1/atoms/:id` and MCP `atom_delete` (MC5). */
export function removeAtom(kernel: Kernel, asker: Asker, id: Id): { removed: Id } {
  const atom = reach(kernel, asker, kernel.get(id));
  // A34: removing a user ends its sessions and tokens, and removing the settings of sign-in changes them.
  if (atom.type === USER || atom.urn === SIGN_IN_SETTINGS) bySession(asker);
  kept(kernel, asker, atom);
  keptMember(kernel, atom);
  keptOwnGrant(kernel, asker, atom);
  keptType(atom, { removed: true });
  // G22: what was published is not removed. G9: a scope keeps its grant list, and its maker's grant in it.
  keptInRegistry(kernel, atom);
  // OW9: recovery marks under `recoveries` are never removed by atom requests.
  keptRecovery(kernel, atom);
  keptGrant(kernel, asker, atom, listOf(kernel, atom), true);
  fixedGrant(kernel, atom);

  const list = listOf(kernel, atom);
  if (list !== null) {
    // W16: a grant list, or a grant, goes with who may share the atom of the list.
    const governed = kernel.get(list.name);
    if (governed !== null) mayDo(kernel, asker, "atom.share", need(kernel, asker, governed));
    else mayDo(kernel, asker, "atom.delete", atom);
  } else {
    mayDo(kernel, asker, "atom.delete", atom);
    // P22: and on every atom below it that has a grant list of its own.
    const below = kernel.listedBelow(atom.id, REMOVE_AT_MOST);
    if (below.length >= REMOVE_AT_MOST) throw new AtomError("atom.too_many");
    for (const listed of below) {
      if (listed !== atom.id) mayDo(kernel, asker, "atom.delete", kernel.get(listed)!);
    }
  }

  // T10: a type in use is not removed.
  typesOnRemove(kernel, atom);
  // A50: a removed user's grant in the list of its directory goes with it; the directory stays.
  if (atom.type === USER) {
    withoutDirectoryGrant(kernel, atom);
    // A4: its ways to sign in and its sessions go with it.
    forgetUser(kernel, atom.id);
  }
  kernel.remove(id);
  return { removed: id };
}

// ---- What the requests share ----

/** W3, W14: an atom the user may read, or atom.not_found. */
export function need(kernel: Kernel, asker: Asker, atom: Atom | null): Atom {
  const found = readable(kernel, asker, atom);
  if (found === null) throw new AtomError("atom.not_found");
  return found;
}

/**
 * W3, W16: the atom a request names. A grant list, or a grant, is reached through the atom
 * of its list, which the user has to be able to read; anything else has to be readable itself.
 */
function reach(kernel: Kernel, asker: Asker, atom: Atom | null): Atom {
  const list = atom === null ? null : listOf(kernel, atom);
  if (atom === null || list === null) return need(kernel, asker, atom);
  // A list for what is out of reach is out of reach through it (W14).
  need(kernel, asker, kernel.get(list.name));
  return atom;
}

/** The parent of a new atom or the place of a move: null for the roots, else an atom the user may read. */
function place(kernel: Kernel, asker: Asker, parent_id: Id | null): Atom | null {
  return parent_id === null ? null : need(kernel, asker, kernel.get(parent_id));
}

/** A34: what changes how someone signs in, or ends sessions or tokens, is not asked with a token. */
function bySession(asker: Asker): void {
  if (asker.scope !== undefined) throw new AtomError("session.unknown");
}

/** W4: the permission, as the kernel asks it (P18: `atom.*` on a system atom is `system.*`), or permission.denied with it. */
export function mayDo(kernel: Kernel, asker: Asker, permission: string, atom: Atom): void {
  if (may(kernel, asker, permission, atom.id)) return;
  const asked = atom.system && permission.startsWith("atom.") ? `system.${permission.slice(5)}` : permission;
  throw new AtomError("permission.denied", asked);
}

/** W18: a urn without a slash, or one of the urns of the seed, is Atom's. Asked before whether it is taken. */
function checkUrn(urn: unknown): void {
  if (urn === null) return;
  if (typeof urn !== "string") throw new AtomError("input.invalid", "urn");
  if (reserved(urn)) throw new AtomError("atom.urn_invalid", urn);
}

function reserved(urn: string): boolean {
  return !urn.includes("/") || ATOMS_URNS.some(prefix => urn.startsWith(prefix));
}

/** W17, OW9: `system/recoveries` and every `atom.recovery` mark below it are written by recovery alone. */
function keptRecovery(kernel: Kernel, atom: Atom | null, type?: unknown): void {
  if (type === "atom.recovery") throw new AtomError("atom.kept", "recoveries");
  if (atom === null) return;
  if (atom.type === "atom.recovery") throw new AtomError("atom.kept", "recoveries");
  const folder = kernel.byUrn("recoveries");
  if (folder !== null && (atom.id === folder.id || atom.path.includes(folder.id))) {
    throw new AtomError("atom.kept", "recoveries");
  }
}

/** W17, A49: what the seed and the administrators rest on stays where and what it is; a user's directory, for anyone but the administrators. */
function kept(kernel: Kernel, asker: Asker, atom: Atom): void {
  if (atom.urn !== null && (KEPT as readonly string[]).includes(atom.urn)) throw new AtomError("atom.kept", atom.urn);
  // W17: nor the grant list of one of them, which is what gives the administrators what is below it.
  // A list the administrators made beside it later is theirs to remove.
  const ofList = listOf(kernel, atom) === atom && atom.urn !== null && reserved(atom.urn) ? kernel.get(atom.name) : null;
  if (ofList !== null && ofList.urn !== null && (KEPT as readonly string[]).includes(ofList.urn)) throw new AtomError("atom.kept", `the grant list of ${ofList.urn}`);
  const lists = kernel.byUrn("rbac");
  const isDirectory = atom.type === DIRECTORY && atom.parent_id === kernel.byUrn("userdirs")?.id;
  const listOfDirectory = lists !== null && atom.type === GRANT_LIST && atom.parent_id === lists.id && kernel.get(atom.name)?.type === DIRECTORY;
  if ((isDirectory || listOfDirectory) && !administrator(kernel, asker.user)) throw new AtomError("atom.kept", "a user's directory");
}

/**
 * A49: a user's own grant in their directory's grant list is changed, moved or removed by the
 * administrators alone: one the user shared their directory with, or the user, does not shut
 * them out of it.
 */
function keptOwnGrant(kernel: Kernel, asker: Asker, atom: Atom): void {
  if (administrator(kernel, asker.user)) return;
  const list = listOf(kernel, atom);
  if (list === null || list === atom) return;
  const directory = kernel.get(list.name);
  if (directory === null || directory.type !== DIRECTORY) return;
  // Put away, every grant in its list is the administrators' alone; in its place, the user's own grant.
  if (!inPlace(kernel, directory)) throw new AtomError("atom.kept", "the grant list of a user's directory put away");
  if (atom.type === GRANT_TO_USER && atom.name === directory.name) throw new AtomError("atom.kept", "a user's own grant to their directory");
}

/** A49: no grant is made in the list of a user's directory put away, but by the administrators. */
function keptPutAwayList(kernel: Kernel, asker: Asker, into: Atom): void {
  if (administrator(kernel, asker.user)) return;
  const directory = kernel.get(into.name);
  if (directory !== null && directory.type === DIRECTORY && !inPlace(kernel, directory)) throw new AtomError("atom.kept", "the grant list of a user's directory put away");
}

/** A user's directory in its place: directly under `userdirs`, named for a user who is there. */
const inPlace = (kernel: Kernel, directory: Atom): boolean => directory.parent_id === kernel.byUrn("userdirs")?.id && kernel.get(directory.name)?.type === USER;

/**
 * A49: a directory under `userdirs` is named for a user only where its grant list holds that
 * user's grant: a directory put away is put back for its own user, and is never made another's.
 */
function namedForItsUser(kernel: Kernel, type: string, parent: Id | null, name: string, id: Id): void {
  const directories = kernel.byUrn("userdirs");
  if (directories === null || parent !== directories.id || type !== DIRECTORY) return;
  if (kernel.get(name)?.type !== USER) return;
  const lists = kernel.byUrn("rbac");
  const list = lists === null ? null : kernel.child(lists.id, id);
  const grant = list === null ? null : kernel.child(list.id, name);
  // The user's own grant, as A48 makes it: they own it.
  if (grant === null || grant.type !== GRANT_TO_USER || grant.doc.role_id !== kernel.byUrn("role/owner")?.id) throw new AtomError("atom.kept", "a user's directory is named for its own user");
}

/** A3: every user but the guest is in `authenticated`, and a request does not change that. */
function keptMember(kernel: Kernel, atom: Atom): void {
  const members = kernel.byUrn("group/authenticated/members");
  if (members !== null && atom.parent_id === members.id) throw new AtomError("atom.kept", "a member of authenticated");
}

function keepsMembers(kernel: Kernel, parent: Atom | null, doc: JsonObject): void {
  const members = kernel.byUrn("group/authenticated/members");
  if (parent !== null && members !== null && parent.id === members.id && doc.name === kernel.byUrn("user/guest")?.id) {
    throw new AtomError("atom.kept", "the guest is not in authenticated");
  }
}

/** W21: the grant to the administrators in a grant list keeps its name, its type and its role, and goes only with its list. */
function fixedGrant(kernel: Kernel, atom: Atom): void {
  const administrators = kernel.byUrn("group/administrators");
  const lists = kernel.byUrn("rbac");
  if (administrators === null || lists === null) return;
  if (atom.type !== GRANT_TO_GROUP || atom.name !== administrators.id) return;
  const list = atom.parent_id === null ? null : kernel.get(atom.parent_id);
  if (list !== null && list.type === GRANT_LIST && list.parent_id === lists.id) throw new AtomError("grant.fixed", "the grant to the administrators");
}

/** The grant list an atom is, or is in, under `rbac`; else null. */
export function listOf(kernel: Kernel, atom: Atom): Atom | null {
  const lists = kernel.byUrn("rbac");
  if (lists === null) return null;
  if (atom.type === GRANT_LIST && atom.parent_id === lists.id) return atom;
  if (atom.parent_id === null) return null;
  const parent = kernel.get(atom.parent_id);
  return parent !== null && parent.type === GRANT_LIST && parent.parent_id === lists.id ? parent : null;
}

/**
 * W16: the permissions a role gives, by their names, for a grant that names it: who makes
 * or changes the grant has to hold each of them on the atom of the list. A role that is
 * not there gives nothing (P12), so asks nothing.
 */
function rolesOf(kernel: Kernel, role_id: unknown): string[] {
  if (typeof role_id !== "string") return [];
  const role = kernel.get(role_id);
  if (role === null || role.type !== "atom.role") return [];
  const names: string[] = [];
  let after: string | undefined;
  do {
    const page = kernel.children(role.id, { limit: 1000, after });
    for (const held of page.atoms) {
      const permission = held.type === "atom.role.permission" ? kernel.get(held.name) : null;
      if (permission !== null) names.push(permission.name);
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  return names;
}

/** Whether a user is one of the administrators. */
function administrator(kernel: Kernel, user: Id): boolean {
  return isAdministrator(kernel, user);
}

/** W21: a grant list that a request makes holds a grant to the administrators, as owners, from the start. */
export function administratorsIn(kernel: Kernel, list: Atom, asker: Asker): void {
  const administrators = kernel.byUrn("group/administrators")!;
  const owner = kernel.byUrn("role/owner")!;
  if (kernel.child(list.id, administrators.id) !== null) return;
  kernel.create({ parent_id: list.id, doc: { name: administrators.id, type: GRANT_TO_GROUP, role_id: owner.id } }, asker.user);
}

/**
 * A3, A48: a user made by a request is in `authenticated`, and has a directory of its own
 * under `userdirs`, with a grant list in which it and the administrators are owners.
 */
export function welcome(kernel: Kernel, user: Atom, asker: Asker): void {
  const members = kernel.byUrn("group/authenticated/members")!;
  kernel.create({ parent_id: members.id, doc: { name: user.id, type: MEMBER } }, asker.user);
  const directories = kernel.byUrn("userdirs")!;
  const directory = kernel.create({ parent_id: directories.id, doc: { name: user.id, type: DIRECTORY } }, asker.user);
  const list = kernel.create({ parent_id: kernel.byUrn("rbac")!.id, doc: { name: directory.id, type: GRANT_LIST } }, asker.user);
  kernel.create({ parent_id: list.id, doc: { name: user.id, type: GRANT_TO_USER, role_id: kernel.byUrn("role/owner")!.id } }, asker.user);
  administratorsIn(kernel, list, asker);
}

/** A50: the grant of a removed user in the list of its directory. */
function withoutDirectoryGrant(kernel: Kernel, user: Atom): void {
  const directories = kernel.byUrn("userdirs");
  const lists = kernel.byUrn("rbac");
  if (directories === null || lists === null) return;
  const directory = kernel.child(directories.id, user.id);
  const list = directory === null ? null : kernel.child(lists.id, directory.id);
  const grant = list === null ? null : kernel.child(list.id, user.id);
  if (grant !== null) kernel.remove(grant.id);
}

/** W8: `If-Match: "<revision>"` is the update that expects that revision. */
function expected(req: Request): number | undefined {
  const header = req.headers.get("if-match");
  if (header === null) return undefined;
  const match = /^"(\d{1,15})"$/.exec(header.trim());
  if (match === null) throw new AtomError("input.invalid", "If-Match");
  return Number(match[1]);
}

/**
 * W9: a body is JSON (`Content-Type: application/json`), an object, and at most `limit`
 * bytes, whether or not it said its length: it is cut off when it is longer.
 */
export async function bodyOf(req: Request, limit: number, tooLarge: "atom.too_large" | "request.too_large"): Promise<JsonObject> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) throw new AtomError("input.invalid", "Content-Type: application/json");
  const said = req.headers.get("content-length");
  if (said !== null && Number(said) > limit) throw new AtomError(tooLarge);
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (req.body !== null) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new AtomError(tooLarge);
      }
      chunks.push(value);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new AtomError("input.invalid", "the body is not JSON");
  }
  return objectOf(parsed, "the body");
}

/** T8: a config as the types read it: an object, or nothing (the kernel refuses what is neither, R13). */
function configOf(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function objectOf(value: unknown, what: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AtomError("input.invalid", `${what}: an object`);
  return value as JsonObject;
}

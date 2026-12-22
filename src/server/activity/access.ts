// AC1 to AC5: shared caller gates, active-administrator verification, and budgeted,
// doc-free permission / W14 / P18 / SC10 `openable` helpers for Activity endpoints.

import { AtomError, type Id } from "../../../contract/model";
import type { KernelReader, Place } from "../../kernel/kernel";
import { agentsOf } from "../agents/kept";
import type { Asker, Scope } from "../asker";
import { SECRET_FOLDERS } from "../atoms";
import { directoryOf } from "../directory";
import { REGISTRY, SCOPE } from "../registry/places";
import { type AskedOf, isAdministrator } from "../store/users";

const GRANT_LIST = "atom.rbac";

/** AC1 to AC6, AG3: true iff the one who asks is no agent, and its user an existing, not-switched-off member of `group/administrators`. */
export async function isActiveAdministrator(kernel: KernelReader, asker: AskedOf): Promise<boolean> {
  if (!(await isAdministrator(kernel, asker))) return false;
  const atom = await kernel.get(asker.user);
  return atom !== null && atom.type === "atom.user" && atom.doc.off !== true;
}

/**
 * AC1, AC2, AC4: caller gate matching LV2:
 * rejects `user/guest`, any atom-bound token (`scope.atoms !== null`, including app tokens per SH18),
 * or a token missing `atom.get` with `403 permission.denied` naming `atom.get`;
 * rejects a token with `atom.get` missing `atom.list` with `403 permission.denied` naming `atom.list`.
 */
export function requireActivityReader(asker: Asker): void {
  if (asker.how === "guest") throw new AtomError("permission.denied", "atom.get");
  if (asker.how === "token") {
    if (asker.scope === undefined || asker.scope.atoms !== null || !asker.scope.permissions.includes("atom.get")) {
      throw new AtomError("permission.denied", "atom.get");
    }
    if (!asker.scope.permissions.includes("atom.list")) {
      throw new AtomError("permission.denied", "atom.list");
    }
  }
}

/** AC1, AC4, AC5: true iff caller is authorized for `GET /api/v1/activity/processes`. */
export function canSeeProcesses(asker: Asker, admin: boolean): boolean {
  if (!admin) return false;
  if (asker.how === "session") return true;
  return asker.how === "token" && asker.scope !== undefined && asker.scope.atoms === null && asker.scope.permissions.includes("system.get");
}

/** AG13: true iff caller is authorized for `GET /api/v1/activity/agents` (session of an active administrator or anyone who has at least one agent). */
export async function canSeeAgents(kernel: KernelReader, asker: Asker, admin: boolean): Promise<boolean> {
  if (asker.how !== "session") return false;
  if (admin) return true;
  return (await agentsOf(kernel, asker.user)).length > 0;
}

/** AC1, AC2: true iff caller (already passed `requireActivityReader`) may cancel runs on `source`. */
export function canCancelAsReader(asker: Asker, admin: boolean): boolean {
  if (!admin) return false;
  if (asker.how === "session") return true;
  return asker.how === "token" && asker.scope !== undefined && asker.scope.atoms === null && asker.scope.permissions.includes("flow.run");
}

const splitPath = (path: string): Id[] => (path.length === 0 ? [] : path.split("/"));

/** A33, P18: checks whether a token's scope permits `permission` on `place`. */
export function scopeAllowsPlace(scope: Scope | undefined, place: Place, permission: "atom.get" | "atom.list"): boolean {
  if (scope === undefined) return true;
  const needed = place.system ? (permission === "atom.get" ? "system.get" : "system.list") : permission;
  if (!scope.permissions.includes(needed)) return false;
  if (scope.atoms === null) return true;
  const ids = splitPath(place.path);
  return ids.some(id => scope.atoms!.includes(id));
}

export interface BudgetedAccess {
  /** Doc-free cached `kernel.place(id)`. */
  getPlace(id: Id): Promise<Place | null>;
  /** W14: true iff `place` lies in a secret folder or in a grant list named for one. */
  isSecretPlace(place: Place): Promise<boolean>;
  /**
   * Budgeted `canBudgeted` + token `P18`/`A33` scope check on `place`.
   * Returns `null` if the group-grant lookup budget is exhausted (never returns `null` when `allowFirst` is true).
   */
  canPlace(place: Place, permission: "atom.get" | "atom.list", allowFirst: boolean): Promise<boolean | null>;
  /** Budgeted `canBudgeted` + token `P18`/`A33` scope check on `id` (doc-free). */
  canId(id: Id, permission: "atom.get" | "atom.list", allowFirst: boolean): Promise<boolean | null>;
  /**
   * SC10: true iff the caller can open `place` in Atoms — outside W14 secret folders, and holding
   * `atom.get` (+ token P18 scope) on `place` and every ancestor up to `My Atoms` when inside their own directory.
   * Returns `null` if the lookup budget is exhausted (never returns `null` when `allowFirst` is true).
   */
  isOpenable(place: Place, allowFirst: boolean): Promise<boolean | null>;
  /** Doc-free `@scope/name` resolution for a registry entry ID, cached per request. */
  entryRef(entryId: Id): Promise<string | null>;
}

/** Creates one per-request budgeted, cached access evaluator inside an active `kernel.reading`. */
export async function createBudgetedAccess(kernel: KernelReader, asker: Asker, lookupBudget: number): Promise<BudgetedAccess> {
  const lookups = { left: lookupBudget };
  const canCache = new Map<string, boolean>();
  const verdictCache = new Map<string, boolean>();
  const placeCache = new Map<Id, Place | null>();
  const openableCache = new Map<Id, boolean>();
  const entryRefCache = new Map<Id, string | null>();
  const secretCache = new Map<Id, boolean>();

  const secrets = new Set<Id>();
  for (const urn of SECRET_FOLDERS) {
    const p = await kernel.placeByUrn(urn);
    if (p !== null) secrets.add(p.id);
  }
  const rbacId = (await kernel.placeByUrn("rbac"))?.id ?? null;
  const registryId = (await kernel.placeByUrn(REGISTRY))?.id ?? null;
  const ownDir = (await directoryOf(kernel, asker.user))?.id ?? null;

  async function getPlace(id: Id): Promise<Place | null> {
    if (placeCache.has(id)) return placeCache.get(id)!;
    const p = await kernel.place(id);
    placeCache.set(id, p);
    return p;
  }

  async function isSecretPlace(place: Place): Promise<boolean> {
    const cached = secretCache.get(place.id);
    if (cached !== undefined) return cached;
    const ids = splitPath(place.path);
    let secret = false;
    for (const id of ids) {
      if (secrets.has(id)) {
        secret = true;
        break;
      }
    }
    if (!secret && rbacId !== null) {
      const at = ids.indexOf(rbacId);
      if (at !== -1 && at + 1 < ids.length) {
        const listPlace = ids[at + 1] === place.id ? place : await getPlace(ids[at + 1]!);
        if (listPlace !== null && listPlace.type === GRANT_LIST) {
          const governed = await getPlace(listPlace.name);
          if (governed !== null) {
            for (const gid of splitPath(governed.path)) {
              if (secrets.has(gid)) {
                secret = true;
                break;
              }
            }
          }
        }
      }
    }
    secretCache.set(place.id, secret);
    return secret;
  }

  async function canPlace(place: Place, permission: "atom.get" | "atom.list", allowFirst: boolean): Promise<boolean | null> {
    const key = `${permission}\0${place.id}`;
    const cached = verdictCache.get(key);
    if (cached !== undefined) return cached;
    if (!scopeAllowsPlace(asker.scope, place, permission)) {
      verdictCache.set(key, false);
      return false;
    }
    let held: boolean | null;
    if (allowFirst) {
      // AC1, AC4: always let item 0 complete evaluation even if it consumes > lookupBudget group grants,
      // while still populating `canCache` and deducting actual spent lookups from `lookups.left`.
      const before = lookups.left;
      const cap = Math.max(before, 1_000_000);
      const probe = { left: cap };
      const res = await kernel.canBudgeted(asker.user, permission, place.id, probe, canCache);
      const spent = cap - probe.left;
      lookups.left = Math.max(0, before - spent);
      held = res ?? (await kernel.can(asker.user, permission, place.id));
    } else {
      held = await kernel.canBudgeted(asker.user, permission, place.id, lookups, canCache);
      if (held === null) return null;
    }
    verdictCache.set(key, held);
    return held;
  }

  async function canId(id: Id, permission: "atom.get" | "atom.list", allowFirst: boolean): Promise<boolean | null> {
    const place = await getPlace(id);
    if (place === null) return false;
    return await canPlace(place, permission, allowFirst);
  }

  async function isOpenable(place: Place, allowFirst: boolean): Promise<boolean | null> {
    const cached = openableCache.get(place.id);
    if (cached !== undefined) return cached;
    if (await isSecretPlace(place)) {
      openableCache.set(place.id, false);
      return false;
    }
    const ids = splitPath(place.path);
    const start = ownDir !== null ? ids.indexOf(ownDir) : -1;
    const check = start === -1 ? ids : ids.slice(start);
    for (const id of check) {
      const p = id === place.id ? place : await getPlace(id);
      if (p === null) {
        openableCache.set(place.id, false);
        return false;
      }
      const ok = await canPlace(p, "atom.get", allowFirst);
      if (ok === null) return null;
      if (!ok) {
        openableCache.set(place.id, false);
        return false;
      }
    }
    openableCache.set(place.id, true);
    return true;
  }

  async function entryRef(entryId: Id): Promise<string | null> {
    if (entryRefCache.has(entryId)) return entryRefCache.get(entryId)!;
    if (registryId === null) {
      entryRefCache.set(entryId, null);
      return null;
    }
    const entryPlace = await getPlace(entryId);
    const scopePlace = entryPlace?.parent_id ? await getPlace(entryPlace.parent_id) : null;
    const ref =
      entryPlace !== null &&
      scopePlace !== null &&
      scopePlace.type === SCOPE &&
      scopePlace.parent_id === registryId &&
      !(await isSecretPlace(entryPlace))
        ? `${scopePlace.name}/${entryPlace.name}`
        : null;
    entryRefCache.set(entryId, ref);
    return ref;
  }

  return { getPlace, isSecretPlace, canPlace, canId, isOpenable, entryRef };
}

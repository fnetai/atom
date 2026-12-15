// AC1 to AC5: shared caller gates, active-administrator verification, and budgeted,
// doc-free permission / W14 / P18 / SC10 `openable` helpers for Activity endpoints.

import { AtomError, type Id } from "../../../contract/model";
import type { Kernel, Place } from "../../kernel/kernel";
import type { Asker, Scope } from "../asker";
import { SECRET_FOLDERS } from "../atoms";
import { directoryOf } from "../directory";
import { isAdministrator } from "../store/users";

const GRANT_LIST = "atom.rbac";

/** AC1 to AC6: true iff `user` is an existing, not-switched-off member of `group/administrators`. */
export function isActiveAdministrator(kernel: Kernel, user: Id): boolean {
  const atom = kernel.get(user);
  return atom !== null && atom.type === "atom.user" && atom.doc.off !== true && isAdministrator(kernel, user);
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
  getPlace(id: Id): Place | null;
  /** W14: true iff `place` lies in a secret folder or in a grant list named for one. */
  isSecretPlace(place: Place): boolean;
  /**
   * Budgeted `canBudgeted` + token `P18`/`A33` scope check on `place`.
   * Returns `null` if the group-grant lookup budget is exhausted (never returns `null` when `allowFirst` is true).
   */
  canPlace(place: Place, permission: "atom.get" | "atom.list", allowFirst: boolean): boolean | null;
  /** Budgeted `canBudgeted` + token `P18`/`A33` scope check on `id` (doc-free). */
  canId(id: Id, permission: "atom.get" | "atom.list", allowFirst: boolean): boolean | null;
  /**
   * SC10: true iff the caller can open `place` in Atoms — outside W14 secret folders, and holding
   * `atom.get` (+ token P18 scope) on `place` and every ancestor up to `My Atoms` when inside their own directory.
   * Returns `null` if the lookup budget is exhausted (never returns `null` when `allowFirst` is true).
   */
  isOpenable(place: Place, allowFirst: boolean): boolean | null;
  /** Doc-free `@scope/name` resolution for a registry entry ID, cached per request. */
  entryRef(entryId: Id): string | null;
}

/** Creates one per-request budgeted, cached access evaluator inside an active `kernel.reading`. */
export function createBudgetedAccess(kernel: Kernel, asker: Asker, lookupBudget: number): BudgetedAccess {
  const lookups = { left: lookupBudget };
  const canCache = new Map<string, boolean>();
  const verdictCache = new Map<string, boolean>();
  const placeCache = new Map<Id, Place | null>();
  const openableCache = new Map<Id, boolean>();
  const entryRefCache = new Map<Id, string | null>();
  const secretCache = new Map<Id, boolean>();

  const secrets = new Set<Id>();
  for (const urn of SECRET_FOLDERS) {
    const p = kernel.placeByUrn(urn);
    if (p !== null) secrets.add(p.id);
  }
  const rbacId = kernel.placeByUrn("rbac")?.id ?? null;
  const ownDir = directoryOf(kernel, asker.user)?.id ?? null;

  function getPlace(id: Id): Place | null {
    if (placeCache.has(id)) return placeCache.get(id)!;
    const p = kernel.place(id);
    placeCache.set(id, p);
    return p;
  }

  function isSecretPlace(place: Place): boolean {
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
        const listPlace = ids[at + 1] === place.id ? place : getPlace(ids[at + 1]!);
        if (listPlace !== null && listPlace.type === GRANT_LIST) {
          const governed = getPlace(listPlace.name);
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

  function canPlace(place: Place, permission: "atom.get" | "atom.list", allowFirst: boolean): boolean | null {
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
      const res = kernel.canBudgeted(asker.user, permission, place.id, probe, canCache);
      const spent = cap - probe.left;
      lookups.left = Math.max(0, before - spent);
      held = res ?? kernel.can(asker.user, permission, place.id);
    } else {
      held = kernel.canBudgeted(asker.user, permission, place.id, lookups, canCache);
      if (held === null) return null;
    }
    verdictCache.set(key, held);
    return held;
  }

  function canId(id: Id, permission: "atom.get" | "atom.list", allowFirst: boolean): boolean | null {
    const place = getPlace(id);
    if (place === null) return false;
    return canPlace(place, permission, allowFirst);
  }

  function isOpenable(place: Place, allowFirst: boolean): boolean | null {
    const cached = openableCache.get(place.id);
    if (cached !== undefined) return cached;
    if (isSecretPlace(place)) {
      openableCache.set(place.id, false);
      return false;
    }
    const ids = splitPath(place.path);
    const start = ownDir !== null ? ids.indexOf(ownDir) : -1;
    const check = start === -1 ? ids : ids.slice(start);
    for (const id of check) {
      const p = id === place.id ? place : getPlace(id);
      if (p === null) {
        openableCache.set(place.id, false);
        return false;
      }
      const ok = canPlace(p, "atom.get", allowFirst);
      if (ok === null) return null;
      if (!ok) {
        openableCache.set(place.id, false);
        return false;
      }
    }
    openableCache.set(place.id, true);
    return true;
  }

  function entryRef(entryId: Id): string | null {
    if (entryRefCache.has(entryId)) return entryRefCache.get(entryId)!;
    const entryPlace = getPlace(entryId);
    const scopePlace = entryPlace?.parent_id ? getPlace(entryPlace.parent_id) : null;
    const ref = entryPlace !== null && scopePlace !== null ? `${scopePlace.name}/${entryPlace.name}` : null;
    entryRefCache.set(entryId, ref);
    return ref;
  }

  return { getPlace, isSecretPlace, canPlace, canId, isOpenable, entryRef };
}

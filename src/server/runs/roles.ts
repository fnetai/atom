// AS3: private ask-role mappings under `runs` (secret folder, W14). Role targets and `direct`
// never live on the public `runs:<version>` mark under `registry`: they live in an atom of
// type `run.roles` (named `<version>`) inside a `run.entry` folder (named `<entry.id>`) under
// `runs`, written in the same transaction as `PUT .../runs` (F2) and removed on `runs: false`
// or when explicitly cleared (`roles: {}` / `direct: false`). Omitting `roles` or `direct`
// preserves the existing setting (matching `secrets`, VT5).

import { AtomError, NAME_LIMIT, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { askedBy, type Asker } from "../asker";
import { RUN_ENTRY, RUN_ROLES, runsOf } from "./places";

/** AS3: bounds and syntax for ask role names and principal targets. */
export const ROLES_AT_MOST = 32;
export const TARGETS_AT_MOST = 32;
export const ROLE_NAME = /^[a-z0-9._-]{1,64}$/;
export const BANNED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const USER_TYPE = "atom.user";
const GROUP_TYPE = "atom.group";

/** AS3: what a version's private `run.roles` atom holds. */
export interface RunRoles {
  roles?: Record<string, string[]>;
  direct?: boolean;
}

/** AS3: what is handed to `caller.mjs` on each leg — role names only, never user or group IDs. */
export interface AskConfig {
  roles: string[];
  direct: boolean;
}

export function isRoleName(name: unknown): name is string {
  return typeof name === "string" && ROLE_NAME.test(name) && !BANNED_KEYS.has(name);
}

/** AS3: syntactic check for a `user:<id>` or `group:<id|urn>` target string (no store lookups). */
export function isTargetSyntax(target: unknown): target is string {
  if (typeof target !== "string") return false;
  if (target === "user:user/guest" || target === "group:group/unauthenticated") return false;
  let suffix: string;
  if (target.startsWith("user:")) suffix = target.slice(5);
  else if (target.startsWith("group:")) suffix = target.slice(6);
  else return false;
  return suffix.length > 0 && suffix.isWellFormed() && Buffer.byteLength(suffix) <= NAME_LIMIT && !CONTROL.test(suffix);
}

/** AS3 step 1 (pre-proof, in `saidBy`): validates `roles` and `direct` syntax, counts, and forbidden literals.
 * Omitting `roles` or `direct` leaves it `undefined` (preserving existing values on write, matching VT5 `secrets`);
 * passing `roles: {}` or `direct: false` explicitly clears that field.
 */
export function parseRolesInput(roles: unknown, direct: unknown): RunRoles {
  const out: RunRoles = {};
  if (direct !== undefined) {
    if (typeof direct !== "boolean") throw new AtomError("input.invalid", "direct: true or false");
    out.direct = direct;
  }
  if (roles !== undefined) {
    if (roles === null || typeof roles !== "object" || Array.isArray(roles)) {
      throw new AtomError("input.invalid", `roles: an object mapping 0 to ${ROLES_AT_MOST} role names to principal lists`);
    }
    const entries = Object.entries(roles as Record<string, unknown>);
    if (entries.length > ROLES_AT_MOST) {
      throw new AtomError("input.invalid", `roles: at most ${ROLES_AT_MOST} role names`);
    }
    const parsed: Record<string, string[]> = Object.create(null);
    for (const [role, list] of entries) {
      if (!isRoleName(role)) throw new AtomError("input.invalid", "roles: role name must be 1 to 64 of a-z 0-9 . _ -");
      if (!Array.isArray(list) || list.length < 1 || list.length > TARGETS_AT_MOST) {
        throw new AtomError("input.invalid", `roles.${role}: 1 to ${TARGETS_AT_MOST} targets`);
      }
      const seen = new Set<string>();
      const targets: string[] = [];
      for (const item of list) {
        if (!isTargetSyntax(item) || seen.has(item)) {
          throw new AtomError("input.invalid", `roles.${role}: unique user:<id> or group:<id|urn> targets, never guest or unauthenticated`);
        }
        seen.add(item);
        targets.push(item);
      }
      parsed[role] = targets;
    }
    out.roles = parsed;
  }
  return out;
}

/** AS3: resolves `user/guest` and `group/unauthenticated` IDs once per read/transaction. */
export interface PrincipalBounds {
  usersId: Id | null;
  groupsId: Id | null;
  guestId: Id | null;
  unauthId: Id | null;
}

export async function principalBounds(kernel: KernelReader): Promise<PrincipalBounds> {
  return {
    usersId: (await kernel.byUrn("users"))?.id ?? null,
    groupsId: (await kernel.byUrn("groups"))?.id ?? null,
    guestId: (await kernel.byUrn("user/guest"))?.id ?? null,
    unauthId: (await kernel.byUrn("group/unauthenticated"))?.id ?? null,
  };
}

/**
 * AS3: resolves a single `group:<id|urn>` suffix to its canonical `atom.group` ID under
 * `groups` (P12), or `null` if none exists or it is `group/unauthenticated`.
 */
export async function resolveGroupSuffix(kernel: KernelReader, suffix: string, bounds: PrincipalBounds): Promise<Id | null> {
  if (bounds.groupsId === null) return null;
  const byId = await kernel.get(suffix);
  const atom =
    byId !== null && byId.type === GROUP_TYPE && byId.parent_id === bounds.groupsId
      ? byId
      : await kernel.byUrn(suffix);
  if (atom === null || atom.type !== GROUP_TYPE || atom.parent_id !== bounds.groupsId) return null;
  if (bounds.unauthId !== null && atom.id === bounds.unauthId) return null;
  return atom.id;
}

/**
 * AS3: resolves a single `user:<id>` suffix to an existing `atom.user` ID under `users`,
 * or `null` if none exists or it is `user/guest`.
 */
export async function resolveUserSuffix(kernel: KernelReader, suffix: string, bounds: PrincipalBounds): Promise<Id | null> {
  if (bounds.usersId === null) return null;
  const atom = await kernel.get(suffix);
  if (atom === null || atom.type !== USER_TYPE || atom.parent_id !== bounds.usersId) return null;
  if (bounds.guestId !== null && atom.id === bounds.guestId) return null;
  return atom.id;
}

/**
 * AS3 step 4 (post-proof reading + write transaction): checks `runs` exists when `roles` or
 * `direct: true` is set, resolves every principal under `users`/`groups` (never guest or
 * unauthenticated), canonicalizes `group:<urn>` to `group:<id>`, and rejects post-canonicalization duplicates.
 */
export async function resolveRolesInput(kernel: KernelReader, input: RunRoles): Promise<RunRoles> {
  const roleEntries = input.roles !== undefined ? Object.entries(input.roles) : [];
  const needsStore = roleEntries.length > 0 || input.direct === true;
  const out: RunRoles = {
    ...(input.direct !== undefined ? { direct: input.direct } : {}),
  };
  if (!needsStore) {
    if (input.roles !== undefined) out.roles = Object.create(null) as Record<string, string[]>;
    return out;
  }
  if ((await runsOf(kernel)) === null) throw new AtomError("store.failed", "the store has no runs");
  const bounds = await principalBounds(kernel);
  if (input.roles !== undefined) {
    const resolved: Record<string, string[]> = Object.create(null);
    for (const [role, targets] of roleEntries) {
      const seen = new Set<string>();
      const canonical: string[] = [];
      for (const target of targets) {
        let norm: string;
        if (target.startsWith("user:")) {
          const id = await resolveUserSuffix(kernel, target.slice(5), bounds);
          if (id === null) throw new AtomError("input.invalid", `roles.${role}: unknown or forbidden user`);
          norm = `user:${id}`;
        } else {
          const id = await resolveGroupSuffix(kernel, target.slice(6), bounds);
          if (id === null) throw new AtomError("input.invalid", `roles.${role}: unknown or forbidden group`);
          norm = `group:${id}`;
        }
        if (seen.has(norm)) throw new AtomError("input.invalid", `roles.${role}: duplicate target after canonicalization`);
        seen.add(norm);
        canonical.push(norm);
      }
      resolved[role] = canonical;
    }
    out.roles = resolved;
  }
  return out;
}

/** AS3: parses a `run.roles` atom's doc safely (using null-prototype map for `roles`). */
export function parseRunRolesAtom(atom: Atom | null): RunRoles | null {
  if (atom === null || atom.type !== RUN_ROLES) return null;
  const doc = atom.doc as Record<string, unknown>;
  const out: RunRoles = {};
  if (doc.direct === true) out.direct = true;
  if (doc.roles !== undefined && doc.roles !== null && typeof doc.roles === "object" && !Array.isArray(doc.roles)) {
    const parsed: Record<string, string[]> = Object.create(null);
    let count = 0;
    for (const [role, list] of Object.entries(doc.roles as Record<string, unknown>)) {
      if (!isRoleName(role) || !Array.isArray(list) || !list.every(isTargetSyntax)) continue;
      parsed[role] = [...list];
      count++;
    }
    if (count > 0) out.roles = parsed;
  }
  return out.roles !== undefined || out.direct === true ? out : null;
}

/** AS3: reads the private `run.roles` atom for `(entry, version)` under `runs`. */
export async function readRunRoles(kernel: KernelReader, entry: Id, version: string): Promise<RunRoles | null> {
  const runs = await runsOf(kernel);
  if (runs === null) return null;
  const folder = await kernel.child(runs.id, entry);
  if (folder === null || folder.type !== RUN_ENTRY) return null;
  return parseRunRolesAtom(await kernel.child(folder.id, version));
}

/** AS3: extracts only the role names and `direct` boolean for `caller.mjs` (never user/group IDs). */
export async function askConfigOf(kernel: KernelReader, entry: Id, version: string): Promise<AskConfig> {
  const cfg = await readRunRoles(kernel, entry, version);
  const roles = cfg?.roles ? Object.keys(cfg.roles).sort() : [];
  return { roles, direct: cfg?.direct === true };
}

/** AS3: equality check on canonicalized `RunRoles` (used by `let.ts` `same`). */
export function sameRunRoles(a: RunRoles | null, b: RunRoles | null): boolean {
  const aDirect = a?.direct === true;
  const bDirect = b?.direct === true;
  if (aDirect !== bDirect) return false;
  const aRoles = a?.roles;
  const bRoles = b?.roles;
  if (aRoles === undefined && bRoles === undefined) return true;
  if (aRoles === undefined || bRoles === undefined) return false;
  const aKeys = Object.keys(aRoles);
  const bKeys = Object.keys(bRoles);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bRoles, key)) return false;
    const al = aRoles[key]!;
    const bl = bRoles[key]!;
    if (al.length !== bl.length || !al.every((t, i) => t === bl[i])) return false;
  }
  return true;
}

/** AS3: returns plain JSON object representation of `roles` (for storage and G12 admin responses). */
export function plainRoles(roles: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [role, list] of Object.entries(roles)) out[role] = [...list];
  return out;
}

/**
 * AS3: writes, merges, or removes the private `run.roles` atom for `(entry, version)` inside the
 * caller's transaction, creating `run.entry` when needed and pruning an empty `run.entry` when
 * removed. Passing `null` (`runs: false`) clears all roles and `direct`; omitting `roles` or
 * `direct` on a `RunRoles` patch preserves the existing value (matching VT5 `secrets`), while
 * passing `roles: {}` or `direct: false` explicitly clears that field.
 * Returns `true` if the stored role configuration changed.
 */
export async function writeRunRoles(kernel: KernelWriter, asker: Asker, entry: Id, version: string, value: RunRoles | null): Promise<boolean> {
  const runs = await runsOf(kernel);
  const folder = runs === null ? null : await kernel.child(runs.id, entry);
  const entryFolder = folder !== null && folder.type === RUN_ENTRY ? folder : null;
  const existing = entryFolder === null ? null : await kernel.child(entryFolder.id, version);
  const before = parseRunRolesAtom(existing);

  let merged: RunRoles | null;
  if (value === null) {
    merged = null;
  } else {
    const nextRoles =
      value.roles === undefined
        ? before?.roles
        : Object.keys(value.roles).length === 0
          ? undefined
          : value.roles;
    const nextDirect =
      value.direct === undefined
        ? before?.direct === true
          ? true
          : undefined
        : value.direct === true
          ? true
          : undefined;
    merged =
      nextRoles !== undefined || nextDirect === true
        ? {
            ...(nextRoles !== undefined ? { roles: nextRoles } : {}),
            ...(nextDirect === true ? { direct: true } : {}),
          }
        : null;
  }

  if (runs === null) {
    if (merged !== null) throw new AtomError("store.failed", "the store has no runs");
    return false;
  }

  if (merged === null) {
    if (existing === null) return false;
    await kernel.remove(existing.id, askedBy(asker));
    // Prune empty `run.entry` folder when its last `run.roles` atom is removed.
    if (entryFolder !== null && (await kernel.namesOfChildren(entryFolder.id, 1)).length === 0) {
      await kernel.remove(entryFolder.id, askedBy(asker));
    }
    return true;
  }

  if (sameRunRoles(before, merged)) return false;
  const targetFolder = entryFolder ?? (await kernel.create({ parent_id: runs.id, doc: { name: entry, type: RUN_ENTRY } }, askedBy(asker)));
  const doc: JsonObject = {
    name: version,
    type: RUN_ROLES,
    ...(merged.roles !== undefined ? { roles: plainRoles(merged.roles) } : {}),
    ...(merged.direct === true ? { direct: true } : {}),
  };
  if (existing === null) await kernel.create({ parent_id: targetFolder.id, doc }, askedBy(asker));
  else await kernel.update(existing.id, { doc }, askedBy(asker));
  return true;
}

/** Optional per-request cache for dynamic principal matching in `GET /me/asks` and `watch`. */
export interface MatchCache {
  bounds?: PrincipalBounds;
  isMember(groupId: Id): boolean | Promise<boolean>;
  /** Reads and caches `readRunRoles(entry, version)`. */
  rolesOf?(entry: Id, version: string): RunRoles | null | Promise<RunRoles | null>;
}

/**
 * AS3, AS5, AS7: checks whether `user` dynamically matches one principal target (`user:<id>` or
 * `group:<id|urn>`), always refusing `user/guest` and `group/unauthenticated` as defense-in-depth.
 */
export async function targetMatches(kernel: KernelReader, user: Id, target: string, cache?: MatchCache): Promise<boolean> {
  const bounds = cache?.bounds ?? (await principalBounds(kernel));
  if (bounds.guestId !== null && user === bounds.guestId) return false;
  if (target.startsWith("user:")) {
    const id = target.slice(5);
    if (bounds.guestId !== null && id === bounds.guestId) return false;
    return id === user;
  }
  if (target.startsWith("group:")) {
    const suffix = target.slice(6);
    const groupId = await resolveGroupSuffix(kernel, suffix, bounds);
    if (groupId === null) return false;
    return cache ? await cache.isMember(groupId) : await kernel.isMember(user, groupId);
  }
  return false;
}

/**
 * AS3, AS5, AS7: checks whether `user` dynamically matches any target in `of` (role names
 * resolved against current `run.roles`, literal `user:`/`group:` targets requiring `direct: true`).
 */
export async function mayAnswerTargets(kernel: KernelReader, user: Id, entry: Id, version: string, of: readonly string[], cache?: MatchCache): Promise<boolean> {
  const cfg = cache?.rolesOf ? await cache.rolesOf(entry, version) : await readRunRoles(kernel, entry, version);
  if (cfg === null) return false;
  for (const item of of) {
    if (item.startsWith("user:") || item.startsWith("group:")) {
      if (cfg.direct !== true) continue;
      if (await targetMatches(kernel, user, item, cache)) return true;
    } else if (cfg.roles !== undefined && Object.hasOwn(cfg.roles, item)) {
      for (const principal of cfg.roles[item]!) {
        if (await targetMatches(kernel, user, principal, cache)) return true;
      }
    }
  }
  return false;
}

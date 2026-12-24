// AC6: target-filtered, budget-safe live updates for `watch: { activity: true }` on `GET /api/v1/watch`.
// Zero idle reads (LV9): enabled on 0 -> 1 `activity: true` watchers (`seededAt = last`, no eager walk),
// cleared on 1 -> 0. Skips `run.entry`/`run.roles`, partitions touched sources into trigger vs address
// (non-admins skip address sources with zero checks and short-circuit on `triggers` root), gates
// registry `runs:*`/`yanked:*`/`withdrawn:*` marks on `atom.get` on the entry, charges `conn.cans`
// strictly on `(user, governingList, permission)` cache misses, stops checking a watcher as soon as
// `activityPending` or `dirty.activity` is set, and is NEVER evaluated during `after` catch-up.

import type { Change, Id } from "../../../contract/model";
import type { KernelReader, Place } from "../../kernel/kernel";
import { isActiveAdministrator } from "../activity/access";
import { RUN, RUN_ENTRY, RUN_ROLES, RUN_SECRET, RUN_SECRETS, runsOf, SOURCE } from "../runs/places";
import { firingsOf } from "../triggers/places";
import type { ConnBudget, Dirty, Folders, GlobalBudget, WatcherTarget } from "./match";

const splitPath = (path: string): Id[] => (path.length === 0 ? [] : path.split("/"));

export interface ActivityWatchTracker {
  /** Whether tracking is enabled (active while >= 1 session watches `activity: true`). */
  readonly active: boolean;
  /** Enables or re-seeds tracking at `atChange` with zero store reads (LV9). */
  seed(atChange: number): void;
  /** Disables tracking when the last `activity: true` watcher leaves (1 -> 0, LV9). */
  clear(): void;
  /** Live-only matching pass (NEVER called on `after` catch-up). Sets `dirty.activity` or `dirty.reset`. */
  matchLive(
    kernel: KernelReader,
    changes: readonly Change[],
    activityWatchers: readonly WatcherTarget[],
    dirties: Map<WatcherTarget, Dirty>,
    conns: Map<WatcherTarget, ConnBudget>,
    global: GlobalBudget,
    folders: Folders,
  ): Promise<void>;
}

/**
 * AC6: budgeted `canBudgeted` check that charges `conn.cans` / `global.cans` strictly on
 * `(user, governingList, permission)` cache misses (never per `sourceId` cache hit).
 * Returns `null` if per-connection or global budget is exhausted.
 */
async function canOnMiss(
  kernel: KernelReader,
  w: WatcherTarget,
  permission: "atom.get" | "atom.list",
  place: Place,
  conn: ConnBudget,
  global: GlobalBudget,
  checkedGovPerm: Map<string, boolean>,
): Promise<boolean | null> {
  let gov = global.govCache.get(place.id);
  if (gov === undefined) {
    gov = await kernel.governing(place.id);
    global.govCache.set(place.id, gov);
  }
  if (gov === null) return false;
  const effective = place.system ? (permission === "atom.get" ? "system.get" : "system.list") : permission;
  const key = `${w.user}\0${gov}\0${effective}`;
  const cached = checkedGovPerm.get(key);
  if (cached !== undefined) return cached;
  if (conn.cans <= 0 || global.cans <= 0) return null;
  const before = Math.min(conn.groups, global.groups);
  const asking = { left: before };
  const held = await kernel.canBudgeted(w.user, permission, place.id, asking, global.cache);
  const spent = before - asking.left;
  conn.cans--;
  global.cans--;
  conn.groups -= spent;
  global.groups -= spent;
  if (held === null) return null;
  checkedGovPerm.set(key, held);
  return held;
}

async function isMemberOnMiss(kernel: KernelReader, user: Id, group: Id, conn: ConnBudget, global: GlobalBudget): Promise<boolean | null> {
  const key = JSON.stringify([user, group]);
  const cached = global.memberCache.get(key);
  if (cached !== undefined) return cached;
  if (conn.groups <= 0 || global.groups <= 0) return null;
  conn.groups--;
  global.groups--;
  const member = await kernel.isMember(user, group);
  global.memberCache.set(key, member);
  return member;
}

function inSecrets(path: readonly Id[], secrets: Set<Id>): boolean {
  for (const id of path) {
    if (secrets.has(id)) return true;
  }
  return false;
}

export function createActivityWatchTracker(): ActivityWatchTracker {
  let active = false;
  let seededAt = 0;

  function seed(atChange: number): void {
    active = true;
    seededAt = atChange;
  }

  function clear(): void {
    active = false;
    seededAt = 0;
  }

  async function matchLive(
    kernel: KernelReader,
    changes: readonly Change[],
    activityWatchers: readonly WatcherTarget[],
    dirties: Map<WatcherTarget, Dirty>,
    conns: Map<WatcherTarget, ConnBudget>,
    global: GlobalBudget,
    folders: Folders,
  ): Promise<void> {
    if (!active || activityWatchers.length === 0) return;

    // Stop early only for watchers already queued for a confirmed store-driven activity notice (never pool-only nudges).
    const candidates = activityWatchers.filter(w => {
      if (w.activityFromStore === true) return false;
      const d = dirties.get(w);
      return d !== undefined && !d.reset && !d.activity;
    });
    if (candidates.length === 0) return;

    const runsRoot = (await runsOf(kernel))?.id ?? null;
    const firingsRoot = (await firingsOf(kernel))?.id ?? null;
    const agentsRoot = (await kernel.placeByUrn("agents"))?.id ?? null;
    const heldRoot = (await kernel.placeByUrn("held"))?.id ?? null;
    const triggersRoot = folders.triggers;
    const triggersPlace = triggersRoot !== null ? await kernel.place(triggersRoot) : null;

    const checkedGovPerm = new Map<string, boolean>();
    const adminCache = new Map<Id, boolean>();
    const triggersAccessCache = new Map<WatcherTarget, boolean | null>();
    const placeCache = new Map<Id, Place | null>();

    const getPlace = async (id: Id): Promise<Place | null> => {
      if (placeCache.has(id)) return placeCache.get(id)!;
      const p = await kernel.place(id);
      placeCache.set(id, p);
      return p;
    };

    // AG3: kept by principal: an administrator's agent is no administrator, whatever its owner is.
    const isAdmin = async (w: WatcherTarget): Promise<boolean> => {
      const principal = w.agent?.id ?? w.user;
      const hit = adminCache.get(principal);
      if (hit !== undefined) return hit;
      const val = await isActiveAdministrator(kernel, w);
      adminCache.set(principal, val);
      return val;
    };

    /** AC6: 1-check short-circuit for non-admins lacking `atom.get` + `atom.list` on `triggers`. */
    const canListTriggers = async (w: WatcherTarget): Promise<boolean | null> => {
      const hit = triggersAccessCache.get(w);
      if (hit !== undefined) return hit;
      if (triggersPlace === null) {
        triggersAccessCache.set(w, false);
        return false;
      }
      const conn = conns.get(w)!;
      const g = await canOnMiss(kernel, w, "atom.get", triggersPlace, conn, global, checkedGovPerm);
      if (g === null) {
        triggersAccessCache.set(w, null);
        return null;
      }
      if (!g) {
        triggersAccessCache.set(w, false);
        return false;
      }
      const l = await canOnMiss(kernel, w, "atom.list", triggersPlace, conn, global, checkedGovPerm);
      if (l === null) {
        triggersAccessCache.set(w, null);
        return null;
      }
      triggersAccessCache.set(w, l);
      return l;
    };

    const needsWatcher = (w: WatcherTarget, changeNum: number): boolean => {
      if (changeNum <= (w.activitySince ?? w.since) || w.activityFromStore === true) return false;
      const d = dirties.get(w)!;
      return !d.reset && !d.activity;
    };

    // Deduplicate touched sources (run sources, firing triggers, modified triggers) and registry entries across the pass.
    const touchedSources = new Map<Id, number>();
    const recordSource = (id: Id, num: number) => {
      const prev = touchedSources.get(id);
      if (prev === undefined || num > prev) touchedSources.set(id, num);
    };

    const touchedRegistryEntries = new Map<Id, number>();
    const recordEntry = (id: Id, num: number) => {
      const prev = touchedRegistryEntries.get(id);
      if (prev === undefined || num > prev) touchedRegistryEntries.set(id, num);
    };

    const touchedAgentOwners = new Map<Id, number>();
    const recordAgentOwner = (ownerId: Id, num: number) => {
      const prev = touchedAgentOwners.get(ownerId);
      if (prev === undefined || num > prev) touchedAgentOwners.set(ownerId, num);
    };
    let agentAdminOnlyNum = 0;

    let triggerRemovedNum = 0;
    let gatewayAddressRemovedNum = 0;
    let adminStatusChangeNum = 0;
    const rbacEvents: Array<{
      num: number;
      targetId: Id;
      listChangeKind: Change["kind"] | null;
      grantNames: Id[] | null;
    }> = [];

    for (const change of changes) {
      if (change.number <= seededAt) continue;

      // 1. Changes inside `runs` (W14 secret folder, handled strictly for `activity: true` here).
      if (runsRoot !== null && change.path.includes(runsRoot)) {
        // AC6, VT11: skip `run.entry`, `run.roles`, `run.secrets`, and `run.secret` completely (zero notices on ask-role or vault-binding/read edits).
        if (change.type === RUN_ENTRY || change.type === RUN_ROLES || change.type === RUN_SECRETS || change.type === RUN_SECRET) continue;
        if (change.type === RUN) {
          const folderPlace = change.parent_id !== null ? await getPlace(change.parent_id) : null;
          if (folderPlace !== null && folderPlace.type === SOURCE) {
            recordSource(folderPlace.name, change.number);
          }
          continue;
        }
        if (change.type === SOURCE && change.kind === "removed") {
          // Only emits if the source atom itself still exists (see touchedSources evaluation below).
          recordSource(change.name, change.number);
          continue;
        }
        continue;
      }

      // 2. Changes inside `firings` (W14 secret folder, handled strictly for `activity: true` here).
      if (firingsRoot !== null && change.path.includes(firingsRoot)) {
        if (change.parent_id === firingsRoot) {
          recordSource(change.name, change.number);
        }
        continue;
      }

      // 2b. AG13: Changes inside `agents` or `held` (W14 secret folders, handled strictly for owner + active admin `activity: true`).
      if (agentsRoot !== null && change.path.includes(agentsRoot)) {
        const idx = change.path.indexOf(agentsRoot);
        if (change.parent_id === agentsRoot) {
          recordAgentOwner(change.name, change.number);
        } else if (idx !== -1 && idx + 1 < change.path.length) {
          const ownerFolder = await getPlace(change.path[idx + 1]!);
          if (ownerFolder !== null) recordAgentOwner(ownerFolder.name, change.number);
          else if (change.number > agentAdminOnlyNum) agentAdminOnlyNum = change.number;
        }
        continue;
      }
      if (heldRoot !== null && change.path.includes(heldRoot)) {
        const idx = change.path.indexOf(heldRoot);
        if (change.parent_id === heldRoot) {
          recordAgentOwner(change.name, change.number);
        } else if (idx !== -1 && idx + 1 < change.path.length) {
          const ownerFolder = await getPlace(change.path[idx + 1]!);
          if (ownerFolder !== null) recordAgentOwner(ownerFolder.name, change.number);
          else if (change.number > agentAdminOnlyNum) agentAdminOnlyNum = change.number;
        }
        continue;
      }

      // Skip any other secret folder (W14).
      if (inSecrets(change.path, folders.secrets) || (change.from !== undefined && inSecrets(change.from.path, folders.secrets))) {
        continue;
      }

      // AG13: Any non-secret write made by an agent (`change.for` is the owner) notifies the owner + active admins.
      if (change.for !== undefined) {
        recordAgentOwner(change.for, change.number);
      }

      // 3. Direct trigger changes under `triggers`.
      if (triggersRoot !== null && (change.parent_id === triggersRoot || change.from?.parent_id === triggersRoot)) {
        if (change.kind === "removed" || (change.kind === "moved" && change.parent_id !== triggersRoot)) {
          if (change.number > triggerRemovedNum) triggerRemovedNum = change.number;
        } else {
          recordSource(change.id, change.number);
        }
        continue;
      }

      // 4. Gateway address removed (admins only).
      if (change.kind === "removed" && folders.gateway !== null && change.path.includes(folders.gateway)) {
        if (change.number > gatewayAddressRemovedNum) gatewayAddressRemovedNum = change.number;
        continue;
      }

      // 5. Registry marks (`runs:*`, `yanked:*`, `withdrawn:*`) and removed entries/scopes (AC6, LV5).
      if (folders.registry !== null && (change.path.includes(folders.registry) || change.from?.path.includes(folders.registry) === true)) {
        const regIdx = change.path.indexOf(folders.registry);
        const depthBelowReg = regIdx === -1 ? -1 : change.path.length - 1 - regIdx;
        const isRelevantMark = (name: string | undefined): boolean =>
          name !== undefined && (name.startsWith("runs:") || name.startsWith("yanked:") || name.startsWith("withdrawn:"));
        if (depthBelowReg === 3 && (isRelevantMark(change.name) || isRelevantMark(change.was?.name))) {
          const entryId = change.path[regIdx + 2]!;
          recordEntry(entryId, change.number);
        } else if (change.kind === "removed" && (depthBelowReg === 1 || depthBelowReg === 2)) {
          const targetId = change.parent_id ?? folders.registry;
          recordEntry(targetId, change.number);
        }
        continue;
      }

      // 6. RBAC revocation/grant changes affecting `triggers`, `gateway`, or `registry`.
      if (folders.rbac !== null && change.id !== folders.rbac && (change.path.includes(folders.rbac) || change.from?.path.includes(folders.rbac) === true)) {
        let targetId: Id | null = null;
        let listChangeKind: Change["kind"] | null = null;
        let grantNames: Id[] | null = null;
        if (change.parent_id === folders.rbac) {
          targetId = change.name;
          listChangeKind = change.kind;
        } else if (change.parent_id !== null) {
          targetId = (await getPlace(change.parent_id))?.name ?? null;
          grantNames = [change.name];
          if (change.was && change.was.name !== change.name) grantNames.push(change.was.name);
        }
        if (targetId !== null) {
          rbacEvents.push({ num: change.number, targetId, listChangeKind, grantNames });
        }
        continue;
      }

      // 7. `group/administrators` member changes and `users` off/removed (RN10 writer/marker revocation).
      if (
        folders.adminGroup !== null &&
        (change.type === "atom.group.member" || change.was?.type === "atom.group.member") &&
        (change.path.includes(folders.adminGroup) || change.from?.path.includes(folders.adminGroup) === true)
      ) {
        if (change.number > adminStatusChangeNum) adminStatusChangeNum = change.number;
        continue;
      }
      if (folders.users !== null && change.parent_id === folders.users && (change.kind === "removed" || change.kind === "updated")) {
        const userAtom = change.kind === "removed" ? null : await kernel.get(change.id);
        if (change.kind === "removed" || userAtom?.doc.off === true) {
          if (change.number > adminStatusChangeNum) adminStatusChangeNum = change.number;
        }
        continue;
      }
    }

    // Evaluate touched sources: partition into trigger (`place.parent_id === triggersRoot`) vs address.
    for (const [sourceId, changeNum] of touchedSources) {
      const place = await getPlace(sourceId);
      // AC6: emit nothing for `SOURCE`/`firings` sweeps whose source is already gone (removal itself already notified).
      if (place === null) continue;
      if (inSecrets(splitPath(place.path), folders.secrets)) continue;
      const isTriggerSource = triggersRoot !== null && place.parent_id === triggersRoot;

      if (isTriggerSource) {
        for (const w of candidates) {
          if (!needsWatcher(w, changeNum)) continue;
          const dirty = dirties.get(w)!;
          const okTriggers = await canListTriggers(w);
          if (okTriggers === null) {
            dirty.reset = true;
            continue;
          }
          if (!okTriggers) continue;
          const okSource = await canOnMiss(kernel, w, "atom.get", place, conns.get(w)!, global, checkedGovPerm);
          if (okSource === null) {
            dirty.reset = true;
            continue;
          }
          if (okSource) dirty.activity = true;
        }
      } else {
        // Address-begun run source: non-admins skip with ZERO store or budget checks (AC6).
        for (const w of candidates) {
          if (!needsWatcher(w, changeNum)) continue;
          if (!(await isAdmin(w))) continue;
          const dirty = dirties.get(w)!;
          const okSource = await canOnMiss(kernel, w, "atom.get", place, conns.get(w)!, global, checkedGovPerm);
          if (okSource === null) {
            dirty.reset = true;
            continue;
          }
          if (okSource) dirty.activity = true;
        }
      }
    }

    // Trigger removed/moved out of `triggers`: notify watchers who can read+list `triggers`.
    if (triggerRemovedNum > 0) {
      for (const w of candidates) {
        if (!needsWatcher(w, triggerRemovedNum)) continue;
        const dirty = dirties.get(w)!;
        const okTriggers = await canListTriggers(w);
        if (okTriggers === null) dirty.reset = true;
        else if (okTriggers) dirty.activity = true;
      }
    }

    // Gateway address removed: notify active admins only.
    if (gatewayAddressRemovedNum > 0) {
      for (const w of candidates) {
        if (!needsWatcher(w, gatewayAddressRemovedNum)) continue;
        if (await isAdmin(w)) dirties.get(w)!.activity = true;
      }
    }

    // Registry `runs:*`/`yanked:*`/`withdrawn:*` marks: notify watchers holding `atom.get` on that entry (LV5, AC6).
    for (const [entryId, changeNum] of touchedRegistryEntries) {
      const place = await getPlace(entryId);
      if (place === null || inSecrets(splitPath(place.path), folders.secrets)) continue;
      for (const w of candidates) {
        if (!needsWatcher(w, changeNum)) continue;
        const dirty = dirties.get(w)!;
        const ok = await canOnMiss(kernel, w, "atom.get", place, conns.get(w)!, global, checkedGovPerm);
        if (ok === null) dirty.reset = true;
        else if (ok) dirty.activity = true;
      }
    }

    // RBAC changes on `triggers`, `gateway`, or `registry` affecting a watcher's grants.
    for (const ev of rbacEvents) {
      const targetPlace = await getPlace(ev.targetId);
      if (folders.secrets.has(ev.targetId)) continue;
      if (targetPlace === null) continue;
      const targetPath = splitPath(targetPlace.path);
      if (inSecrets(targetPath, folders.secrets)) continue;

      const onTriggers = triggersRoot !== null && (ev.targetId === triggersRoot || targetPlace.parent_id === triggersRoot);
      const onGateway = folders.gateway !== null && targetPath.includes(folders.gateway);
      const onRegistry = folders.registry !== null && targetPath.includes(folders.registry);
      if (!onTriggers && !onGateway && !onRegistry) continue;

      const isListLifecycle = ev.listChangeKind === "created" || ev.listChangeKind === "removed";
      for (const w of candidates) {
        if (!needsWatcher(w, ev.num)) continue;
        // Non-admins never see address runs under gateway.
        if (onGateway && !(await isAdmin(w))) continue;
        const dirty = dirties.get(w)!;
        const conn = conns.get(w)!;

        let matchedGrant: boolean | null = false;
        if (ev.grantNames !== null) {
          for (const name of ev.grantNames) {
            if (name === w.user) {
              matchedGrant = true;
              break;
            }
            const member = await isMemberOnMiss(kernel, w.user, name, conn, global);
            if (member === null) {
              matchedGrant = null;
              break;
            }
            if (member) {
              matchedGrant = true;
              break;
            }
          }
        }
        if (matchedGrant === null) {
          dirty.reset = true;
          continue;
        }
        if (matchedGrant) {
          dirty.activity = true;
          continue;
        }
        if (isListLifecycle) {
          // A closing grant list created/removed on triggers, gateway, or registry affects watchers whose access changed.
          if (onTriggers) {
            if (ev.targetId === triggersRoot && ev.listChangeKind === "removed") {
              dirty.activity = true;
            } else {
              const ok = await canListTriggers(w);
              if (ok === null) dirty.reset = true;
              else if (ok) dirty.activity = true;
            }
          } else if (onGateway && (await isAdmin(w))) {
            dirty.activity = true;
          } else if (onRegistry) {
            let ok = await canOnMiss(kernel, w, "atom.get", targetPlace, conn, global, checkedGovPerm);
            if (ok === null) {
              dirty.reset = true;
              continue;
            }
            if (!ok && ev.listChangeKind === "created" && targetPlace.parent_id !== null) {
              const parentPlace = await getPlace(targetPlace.parent_id);
              if (parentPlace !== null && !inSecrets(splitPath(parentPlace.path), folders.secrets)) {
                ok = await canOnMiss(kernel, w, "atom.get", parentPlace, conn, global, checkedGovPerm);
                if (ok === null) {
                  dirty.reset = true;
                  continue;
                }
              }
            }
            if (ok) dirty.activity = true;
          }
        }
      }
    }

    // AG13: Agent lifecycle, held-call, and agent-authored writes notify the agent's owner (session) and active admins (session).
    for (const [ownerId, changeNum] of touchedAgentOwners) {
      for (const w of candidates) {
        if (!needsWatcher(w, changeNum)) continue;
        if (w.scope !== undefined || w.agent !== undefined) continue;
        if (w.user === ownerId || (await isAdmin(w))) {
          dirties.get(w)!.activity = true;
        }
      }
    }
    if (agentAdminOnlyNum > 0) {
      for (const w of candidates) {
        if (!needsWatcher(w, agentAdminOnlyNum)) continue;
        if (w.scope !== undefined || w.agent !== undefined) continue;
        if (await isAdmin(w)) dirties.get(w)!.activity = true;
      }
    }

    // `group/administrators` & user off/removed: notify active admins (affected user already receives `reset` via match.ts).
    if (adminStatusChangeNum > 0) {
      for (const w of candidates) {
        if (!needsWatcher(w, adminStatusChangeNum)) continue;
        if (await isAdmin(w)) dirties.get(w)!.activity = true;
      }
    }
  }

  return {
    get active() {
      return active;
    },
    seed,
    clear,
    matchLive,
  };
}

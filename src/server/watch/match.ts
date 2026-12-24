// LV3, LV5, LV10 (the-live-updates.md): permission-aware change matching for open watchers.
// Runs synchronously inside a single `kernel.reading(...)` (ST18) before any socket write.
// Enforces W14 (secret folders never notify), P4/P18/P20/P21 RBAC rules, GW14 gateway/registry
// parity, SH6/SH7/SH16/F4 app & flow-writer rules, post-revocation path drop, and
// per-connection + global permission-check budgets.

import { administratorsGroup } from "../store/users";
import type { Change, Id, JsonObject } from "../../../contract/model";
import type { KernelReader, Place } from "../../kernel/kernel";
import type { Scope } from "../asker";
import { SECRET_FOLDERS } from "../atoms";
import type { ActivityWatchTracker } from "./activity-watch";
import type { AskWatchTracker } from "./asks-watch";

/** LV3: maximum readable addresses scanned when collecting served entries for a watched gateway subtree. */
export const GATEWAY_SCAN_AT_MOST = 256;
/** LV10: per-connection and global permission-check budgets per pass (or per watch/catch-up). */
export const CANS_PER_CONN = 100;
export const GROUPS_PER_CONN = 1000;
export const CANS_PER_PASS = 1000;
export const GROUPS_PER_PASS = 10_000;
/** LV10: cap on gateway subtree rescans per pass and total marker-loss registry reads. */
const GATEWAY_RESCANS_PER_PASS = 16;
const MARKER_SCAN_BUDGET = 500;

export interface GatewayTracked {
  entries: Set<string>;
  /** F4: users who last wrote a readable `serves.flow` address under this host. */
  flowWriters: Set<Id>;
  capped: boolean;
}

export interface WatcherTarget {
  readonly user: Id;
  /** AG3: the agent that asks, with an agent's key; an agent is never an administrator. */
  readonly agent?: { readonly id: Id; readonly owner: Id; readonly revision?: number };
  readonly scope: Scope | undefined;
  atoms: Set<Id>;
  subtrees: Set<Id>;
  roots: boolean;
  apps: boolean;
  asks: boolean;
  activity: boolean;
  /** AC6: true when a confirmed store-driven `activity: true` notice is already queued (never set by pool-only nudges). */
  activityFromStore?: boolean;
  /** Current known path (root..self) for each watched atom/subtree that was readable. Dropped on revocation. */
  paths: Map<Id, Id[]>;
  /** Tracked `@scope/entry` names and flow writers served by each watched `subtrees` host under `gateway`. */
  gatewayEntries: Map<Id, GatewayTracked>;
  /** Store change number at which this watcher's paths were recorded; skips `change.number <= since`. */
  since: number;
  /** AS10: optional per-kind watermark for kept `asks: true` across in-place watch updates (defaults to `since`). */
  asksSince?: number;
  /** AC6: optional per-kind watermark for kept `activity: true` across in-place watch updates (defaults to `since`). */
  activitySince?: number;
  /** MC7: when true, `recordWatched`/`stillReadable`/updates require `atom.get` (`system.get`) and never fall back to `atom.list`-only. */
  getOnly?: boolean;
  /** MC7: when true, `atoms` subscriptions notify only for changes/moves/removals/access-loss of the atom itself, never unrelated child edits. */
  selfOnly?: boolean;
  /** MC7: extra atom IDs hidden from this watcher (e.g. `settings/sign-in` on MCP). */
  hidden?: ReadonlySet<Id>;
}

export interface Dirty {
  atoms: Set<Id>;
  subtrees: Set<Id>;
  roots: boolean;
  apps: boolean;
  asks: boolean;
  activity: boolean;
  reset: boolean;
}

export interface GlobalBudget {
  cans: number;
  groups: number;
  cache: Map<string, boolean>;
  govCache: Map<Id, Id | null>;
  memberCache: Map<string, boolean>;
}

export interface ConnBudget {
  cans: number;
  groups: number;
}

/** Special seed folders resolved once inside `kernel.reading` without reading docs. */
export interface Folders {
  secrets: Set<Id>;
  rbac: Id | null;
  roles: Id | null;
  groups: Id | null;
  adminGroup: Id | null;
  users: Id | null;
  userdirs: Id | null;
  registry: Id | null;
  gateway: Id | null;
  triggers: Id | null;
}

const splitPath = (path: string): Id[] => (path.length === 0 ? [] : path.split("/"));

export function hasTargets(w: WatcherTarget): boolean {
  return w.atoms.size > 0 || w.subtrees.size > 0 || w.roots || w.apps || w.asks || w.activity;
}

export function emptyDirty(): Dirty {
  return { atoms: new Set(), subtrees: new Set(), roots: false, apps: false, asks: false, activity: false, reset: false };
}

export function isDirty(d: Dirty): boolean {
  return d.reset || d.roots || d.apps || d.asks || d.activity || d.atoms.size > 0 || d.subtrees.size > 0;
}

export function newGlobalBudget(): GlobalBudget {
  return { cans: CANS_PER_PASS, groups: GROUPS_PER_PASS, cache: new Map(), govCache: new Map(), memberCache: new Map() };
}

/** Resolves the seed folders doc-free inside the active `kernel.reading`. */
export async function foldersOf(kernel: KernelReader): Promise<Folders> {
  const secrets = new Set<Id>();
  for (const urn of SECRET_FOLDERS) {
    const place = await kernel.placeByUrn(urn);
    if (place !== null) secrets.add(place.id);
  }
  return {
    secrets,
    rbac: (await kernel.placeByUrn("rbac"))?.id ?? null,
    roles: (await kernel.placeByUrn("roles"))?.id ?? null,
    groups: (await kernel.placeByUrn("groups"))?.id ?? null,
    adminGroup: await administratorsGroup(kernel),
    users: (await kernel.placeByUrn("users"))?.id ?? null,
    userdirs: (await kernel.placeByUrn("userdirs"))?.id ?? null,
    registry: (await kernel.placeByUrn("registry"))?.id ?? null,
    gateway: (await kernel.placeByUrn("gateway"))?.id ?? null,
    triggers: (await kernel.placeByUrn("triggers"))?.id ?? null,
  };
}

/** Whether a path touches any secret folder (W14). */
function inSecrets(path: readonly Id[], secrets: Set<Id>): boolean {
  for (const id of path) {
    if (secrets.has(id)) return true;
  }
  return false;
}

/** Whether a token's scope allows `permission` on `place` (A33, P18, MC7: enforces `scope.atoms` ancestry). */
export function scopeAllows(scope: Scope | undefined, place: Place, permission: "atom.get" | "atom.list" | "system.list"): boolean {
  if (scope === undefined) return true;
  if (permission === "system.list") {
    if (!scope.permissions.includes("system.list")) return false;
  } else {
    const needed = place.system ? (permission === "atom.get" ? "system.get" : "system.list") : permission;
    if (!scope.permissions.includes(needed)) return false;
  }
  if (scope.atoms !== null) {
    if (scope.exact === true) {
      if (!scope.atoms.includes(place.id)) return false;
    } else {
      const path = splitPath(place.path);
      if (!path.some(id => scope.atoms!.includes(id))) return false;
    }
  }
  return true;
}

/** Whether `path` touches any watcher-specific hidden atom (e.g. MC7 `settings/sign-in`). */
function inHidden(path: readonly Id[], hidden: ReadonlySet<Id> | undefined): boolean {
  if (hidden === undefined || hidden.size === 0) return false;
  for (const id of path) {
    if (hidden.has(id)) return true;
  }
  return false;
}

/** W14: whether `place` is a grant list under `system/rbac` governing a secret folder or atom inside one (or a grant inside such a list). */
async function isGovernedSecret(kernel: KernelReader, place: Place, path: readonly Id[], folders: Folders): Promise<boolean> {
  if (folders.rbac === null) return false;
  const at = path.indexOf(folders.rbac);
  if (at === -1 || at + 1 >= path.length) return false;
  const listId = path[at + 1]!;
  const list = listId === place.id ? place : await kernel.place(listId);
  if (list === null || list.type !== "atom.rbac") return false;
  if (folders.secrets.has(list.name)) return true;
  const target = await kernel.place(list.name);
  return target !== null && inSecrets(splitPath(target.path), folders.secrets);
}

/**
 * Budgeted `can` check respecting both per-connection and global budgets plus token scope (A33, P18).
 * Returns `null` if either budget is exhausted (caller must fall back to `reset`).
 */
async function canCheck(
  kernel: KernelReader,
  w: WatcherTarget,
  permission: "atom.get" | "atom.list" | "system.list",
  atomId: Id,
  conn: ConnBudget,
  global: GlobalBudget,
  placeHint?: Place | null,
  folders?: Folders,
): Promise<boolean | null> {
  const place = placeHint !== undefined ? placeHint : await kernel.place(atomId);
  if (place === null) return false;
  const path = splitPath(place.path);
  if (w.hidden !== undefined && w.hidden.size > 0 && inHidden(path, w.hidden)) return false;
  if (folders !== undefined && (inSecrets(path, folders.secrets) || (await isGovernedSecret(kernel, place, path, folders)))) return false;
  if (!scopeAllows(w.scope, place, permission)) return false;
  if (conn.cans <= 0 || global.cans <= 0) return null;
  const before = Math.min(conn.groups, global.groups);
  const asking = { left: before };
  const held = await kernel.canBudgeted(w.user, permission, atomId, asking, global.cache);
  const spent = before - asking.left;
  conn.cans--;
  global.cans--;
  conn.groups -= spent;
  global.groups -= spent;
  return held;
}

/** Budgeted & cached `kernel.governing(id)` lookup. Returns `undefined` when budget exhausted. */
async function governingCached(kernel: KernelReader, id: Id, conn: ConnBudget, global: GlobalBudget): Promise<Id | null | undefined> {
  if (global.govCache.has(id)) return global.govCache.get(id)!;
  if (conn.cans <= 0 || global.cans <= 0) return undefined;
  conn.cans--;
  global.cans--;
  const gov = await kernel.governing(id);
  global.govCache.set(id, gov);
  return gov;
}

/** Budgeted & cached `kernel.isMember(user, group)` lookup. Returns `null` when budget exhausted. */
async function isMemberCached(kernel: KernelReader, user: Id, group: Id, conn: ConnBudget, global: GlobalBudget): Promise<boolean | null> {
  const key = JSON.stringify([user, group]);
  const cached = global.memberCache.get(key);
  if (cached !== undefined) return cached;
  if (conn.cans <= 0 || global.cans <= 0) return null;
  conn.cans--;
  global.cans--;
  const member = await kernel.isMember(user, group);
  global.memberCache.set(key, member);
  return member;
}

/** Extracts `@scope/name` and whether it is a `flow` from a gateway address's `serves` (GW6, F4). */
function servedInfoOf(doc: JsonObject): { of: string; isFlow: boolean } | null {
  const serves = doc.serves;
  if (typeof serves !== "object" || serves === null || Array.isArray(serves)) return null;
  const s = serves as JsonObject;
  const files = s.files;
  if (typeof files === "object" && files !== null && !Array.isArray(files) && typeof (files as JsonObject).of === "string") {
    return { of: (files as JsonObject).of as string, isFlow: false };
  }
  const flow = s.flow;
  if (typeof flow === "object" && flow !== null && !Array.isArray(flow) && typeof (flow as JsonObject).of === "string") {
    return { of: (flow as JsonObject).of as string, isFlow: true };
  }
  return null;
}

/**
 * LV3: collects `@scope/entry` names and flow writers (F4) from at most `GATEWAY_SCAN_AT_MOST`
 * readable addresses under a watched `subtrees` atom under `gateway`, using P20 `subtreeAs` checks.
 */
export async function scanGatewayHost(kernel: KernelReader, w: WatcherTarget, hostId: Id, folders: Folders, conn: ConnBudget, global: GlobalBudget): Promise<GatewayTracked> {
  const entries = new Set<string>();
  const flowWriters = new Set<Id>();
  const host = await kernel.place(hostId);
  if (host === null || folders.gateway === null) return { entries, flowWriters, capped: false };
  const hostPath = splitPath(host.path);
  if (!hostPath.includes(folders.gateway) || inSecrets(hostPath, folders.secrets)) return { entries, flowWriters, capped: false };
  const canGet = await canCheck(kernel, w, "atom.get", hostId, conn, global, host);
  if (canGet !== true) return { entries, flowWriters, capped: canGet === null };
  const canList = await canCheck(kernel, w, "atom.list", hostId, conn, global, host);
  if (canList !== true) {
    if (canList === null) return { entries, flowWriters, capped: true };
    const atom = await kernel.get(hostId);
    const info = atom ? servedInfoOf(atom.doc) : null;
    if (info !== null) {
      entries.add(info.of);
      if (info.isFlow && atom!.updated_by) flowWriters.add(atom!.updated_by);
    }
    return { entries, flowWriters, capped: false };
  }
  const closing = [...folders.secrets];
  const page = await kernel.subtreeAs(w.user, "atom.list", hostId, { limit: GATEWAY_SCAN_AT_MOST }, "atom.get", closing);
  for (let i = 0; i < page.atoms.length; i++) {
    const atom = page.atoms[i]!;
    if (page.held?.[i] !== true) continue;
    const place = await kernel.place(atom.id);
    if (place === null || !scopeAllows(w.scope, place, "atom.get") || !scopeAllows(w.scope, place, "atom.list")) continue;
    const info = servedInfoOf(atom.doc);
    if (info !== null) {
      entries.add(info.of);
      if (info.isFlow && atom.updated_by) flowWriters.add(atom.updated_by);
    }
  }
  return { entries, flowWriters, capped: page.next !== null };
}

/**
 * LV3, LV10: populates `w.paths` and `w.gatewayEntries` inside one `kernel.reading`, sharing
 * one per-connection permission budget across all watched targets.
 * Returns `true` if every watched `atoms`/`subtrees` id is currently readable (`get || list`)
 * within budget; `false` triggers `reset` when `after` is supplied.
 */
export async function recordWatched(kernel: KernelReader, w: WatcherTarget, folders: Folders): Promise<boolean> {
  w.paths.clear();
  w.gatewayEntries.clear();
  const conn: ConnBudget = { cans: CANS_PER_CONN, groups: GROUPS_PER_CONN };
  const global = newGlobalBudget();
  let allReadable = true;
  const all = new Set<Id>([...w.atoms, ...w.subtrees]);
  for (const id of all) {
    const place = await kernel.place(id);
    if (place === null) {
      allReadable = false;
      continue;
    }
    const path = splitPath(place.path);
    if (inSecrets(path, folders.secrets) || inHidden(path, w.hidden) || (await isGovernedSecret(kernel, place, path, folders))) {
      allReadable = false;
      continue;
    }
    const g = await canCheck(kernel, w, "atom.get", id, conn, global, place, folders);
    if (g === null) {
      allReadable = false;
      continue;
    }
    let readable = g;
    if (!readable && !w.getOnly) {
      const l = await canCheck(kernel, w, "atom.list", id, conn, global, place);
      if (l === null) {
        allReadable = false;
        continue;
      }
      readable = l;
    }
    if (!readable) {
      allReadable = false;
      continue;
    }
    w.paths.set(id, path);
  }
  if (folders.gateway !== null) {
    for (const subId of w.subtrees) {
      const path = w.paths.get(subId);
      if (path !== undefined && path.includes(folders.gateway)) {
        w.gatewayEntries.set(subId, await scanGatewayHost(kernel, w, subId, folders, conn, global));
      }
    }
  }
  return allReadable;
}

/** Checks P20 visibility along a subtree from `rootId` (inclusive: `atom.get` + `atom.list`) down through `chain` (`atom.list` on each). */
async function subtreeVisible(
  kernel: KernelReader,
  w: WatcherTarget,
  rootId: Id,
  chain: readonly Id[],
  conn: ConnBudget,
  global: GlobalBudget,
): Promise<boolean | null> {
  const g = await canCheck(kernel, w, "atom.get", rootId, conn, global);
  if (g === null) return null;
  if (!g) return false;
  const l = await canCheck(kernel, w, "atom.list", rootId, conn, global);
  if (l === null) return null;
  if (!l) return false;
  for (const id of chain) {
    const ok = await canCheck(kernel, w, "atom.list", id, conn, global);
    if (ok === null) return null;
    if (!ok) return false;
  }
  return true;
}

/** Whether `watcher` still holds `atom.get` (or `atom.list` unless `getOnly`) on `id`; returns `null` on budget exhaustion. */
async function stillReadable(kernel: KernelReader, w: WatcherTarget, id: Id, conn: ConnBudget, global: GlobalBudget, folders?: Folders): Promise<boolean | null> {
  const g = await canCheck(kernel, w, "atom.get", id, conn, global, undefined, folders);
  if (g === null) return null;
  if (g || w.getOnly) return g;
  return await canCheck(kernel, w, "atom.list", id, conn, global, undefined, folders);
}

/** Seeks children whose names start with `prefix` using doc-free `namesOfChildren` (as `apps/marks.ts:98` does). */
async function prefixedNames(kernel: KernelReader, parentId: Id, prefix: string, budget: { left: number }): Promise<string[] | null> {
  const found: string[] = [];
  let after = prefix;
  while (budget.left > 0) {
    const step = Math.min(100, budget.left);
    const names = await kernel.namesOfChildren(parentId, step, after);
    budget.left -= Math.max(1, names.length);
    for (const name of names) {
      if (!name.startsWith(prefix)) return found;
      found.push(name);
    }
    if (names.length < step) return found;
    after = names.at(-1)!;
  }
  return null;
}

/**
 * Helper for LV5 `group/administrators` & user off/removed: checks whether `affectedUser`
 * wrote an `app:*` or `runs:*` mark (using doc-free index seeks, working past >=200 versions)
 * or a served flow address (F4) on any watched gateway host, respecting `changeNumber <= w.since`.
 */
async function notifyMarkerLoss(
  kernel: KernelReader,
  affectedUser: Id,
  changeNumber: number,
  watchers: readonly WatcherTarget[],
  dirties: Map<WatcherTarget, Dirty>,
  conns: Map<WatcherTarget, ConnBudget>,
  global: GlobalBudget,
  folders: Folders,
): Promise<void> {
  const relevant = watchers.filter(w => changeNumber > w.since && (w.apps || w.gatewayEntries.size > 0) && !dirties.get(w)!.reset);
  if (relevant.length === 0) return;

  // F4: notify watched gateway hosts where `affectedUser` wrote a readable `serves.flow` address.
  for (const w of relevant) {
    const dirty = dirties.get(w)!;
    for (const [hostId, tracked] of w.gatewayEntries) {
      if (dirty.subtrees.has(hostId)) continue;
      if (tracked.capped || tracked.flowWriters.has(affectedUser)) {
        const okHost = await canCheck(kernel, w, "atom.get", hostId, conns.get(w)!, global);
        if (okHost === null) {
          dirty.reset = true;
          break;
        }
        if (okHost) dirty.subtrees.add(hostId);
      }
    }
  }

  if (folders.registry === null) return;
  const appEntries: Id[] = [];
  const runEntries = new Map<string, Id>();
  const scanBudget = { left: MARKER_SCAN_BUDGET };
  let overflow = false;

  let scopeAfter: string | undefined;
  outer: while (scanBudget.left > 0) {
    const scopeNames = await kernel.namesOfChildren(folders.registry, Math.min(100, scanBudget.left), scopeAfter);
    scanBudget.left -= Math.max(1, scopeNames.length);
    for (const scopeName of scopeNames) {
      const scope = await kernel.child(folders.registry, scopeName);
      if (scope === null) continue;
      let entryAfter: string | undefined;
      while (scanBudget.left > 0) {
        const entryNames = await kernel.namesOfChildren(scope.id, Math.min(100, scanBudget.left), entryAfter);
        scanBudget.left -= Math.max(1, entryNames.length);
        for (const entryName of entryNames) {
          const entry = await kernel.child(scope.id, entryName);
          if (entry === null) continue;
          const appNames = await prefixedNames(kernel, entry.id, "app:", scanBudget);
          const runNames = appNames === null ? null : await prefixedNames(kernel, entry.id, "runs:", scanBudget);
          if (appNames === null || runNames === null) {
            overflow = true;
            break outer;
          }
          for (const markName of appNames) {
            const mark = await kernel.child(entry.id, markName);
            if (mark !== null && mark.updated_by === affectedUser) {
              appEntries.push(entry.id);
              break;
            }
          }
          for (const markName of runNames) {
            const mark = await kernel.child(entry.id, markName);
            if (mark !== null && mark.updated_by === affectedUser) {
              runEntries.set(`${scopeName}/${entryName}`, entry.id);
              break;
            }
          }
        }
        if (entryNames.length < 100) break;
        entryAfter = entryNames.at(-1)!;
      }
    }
    if (scopeNames.length < 100) break;
    scopeAfter = scopeNames.at(-1)!;
  }
  if (scanBudget.left <= 0) overflow = true;

  for (const w of relevant) {
    const dirty = dirties.get(w)!;
    if (dirty.reset) continue;
    if (overflow) {
      dirty.reset = true;
      continue;
    }
    const conn = conns.get(w)!;
    if (w.apps && !dirty.apps) {
      for (const entryId of appEntries) {
        const ok = await canCheck(kernel, w, "atom.get", entryId, conn, global);
        if (ok === null) {
          dirty.reset = true;
          break;
        }
        if (ok) {
          dirty.apps = true;
          break;
        }
      }
    }
    if (!dirty.reset && w.gatewayEntries.size > 0 && runEntries.size > 0) {
      for (const [hostId, tracked] of w.gatewayEntries) {
        if (dirty.subtrees.has(hostId)) continue;
        for (const [entryRef, entryId] of runEntries) {
          if (!tracked.capped && !tracked.entries.has(entryRef)) continue;
          const okHost = await canCheck(kernel, w, "atom.get", hostId, conn, global);
          if (okHost === null) {
            dirty.reset = true;
            break;
          }
          if (!okHost) break;
          const okEntry = await canCheck(kernel, w, "atom.get", entryId, conn, global);
          if (okEntry === null) {
            dirty.reset = true;
            break;
          }
          if (okEntry) {
            dirty.subtrees.add(hostId);
            break;
          }
        }
        if (dirty.reset) break;
      }
    }
  }
}

/**
 * Evaluates `changes` against `watchers` inside one `kernel.reading` (ST18).
 * Returns a map from each watcher with non-empty updates to its `Dirty` set.
 * Also updates `w.paths` (dropping revoked/removed paths, updating moved paths) and
 * refreshes `w.gatewayEntries` (deduplicated & capped) when a watched gateway host's subtree changed.
 */
export async function matchChanges(
  kernel: KernelReader,
  changes: readonly Change[],
  watchers: readonly WatcherTarget[],
  folders: Folders,
  global: GlobalBudget = newGlobalBudget(),
  asksTracker?: AskWatchTracker,
  activityTracker?: ActivityWatchTracker,
): Promise<Map<WatcherTarget, Dirty>> {
  const dirties = new Map<WatcherTarget, Dirty>();
  const conns = new Map<WatcherTarget, ConnBudget>();
  if (changes.length === 0 || watchers.length === 0) return dirties;

  for (const w of watchers) {
    dirties.set(w, emptyDirty());
    conns.set(w, { cans: CANS_PER_CONN, groups: GROUPS_PER_CONN });
  }

  // Index watchers by watched target ids & recorded paths for one lookup per path atom (at most 64, H17).
  const byAtom = new Map<Id, WatcherTarget[]>();
  const bySubtree = new Map<Id, WatcherTarget[]>();
  const byRecordedPath = new Map<Id, Array<{ w: WatcherTarget; target: Id }>>();
  const rootsWatchers: WatcherTarget[] = [];
  const appsWatchers: WatcherTarget[] = [];
  const asksWatchers: WatcherTarget[] = [];
  const activityWatchers: WatcherTarget[] = [];
  const gatewayWatchers: WatcherTarget[] = [];

  const pushMap = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };

  const indexRecordedPath = (w: WatcherTarget, target: Id, path: readonly Id[]) => {
    for (const ancestor of path) pushMap(byRecordedPath, ancestor, { w, target });
  };

  for (const w of watchers) {
    for (const id of w.atoms) pushMap(byAtom, id, w);
    for (const id of w.subtrees) pushMap(bySubtree, id, w);
    for (const [target, path] of w.paths) indexRecordedPath(w, target, path);
    if (w.roots) rootsWatchers.push(w);
    if (w.apps) appsWatchers.push(w);
    if (w.asks) asksWatchers.push(w);
    if (w.activity) activityWatchers.push(w);
    if (w.gatewayEntries.size > 0) gatewayWatchers.push(w);
  }

  // Deduplicated set of gateway hosts to refresh at end of pass (`Map<watcher, Set<hostId>>`).
  const gatewayHostsToRefresh = new Map<WatcherTarget, Set<Id>>();
  const queueGatewayRefresh = (w: WatcherTarget, hostId: Id) => {
    if (!w.gatewayEntries.has(hostId)) return;
    let set = gatewayHostsToRefresh.get(w);
    if (!set) {
      set = new Set();
      gatewayHostsToRefresh.set(w, set);
    }
    set.add(hostId);
  };

  const markTarget = (w: WatcherTarget, dirty: Dirty, id: Id) => {
    if (w.atoms.has(id)) dirty.atoms.add(id);
    if (w.subtrees.has(id)) dirty.subtrees.add(id);
  };

  for (const change of changes) {
    // W14: secret folders never produce a notice, for anyone.
    if (inSecrets(change.path, folders.secrets) || (change.from !== undefined && inSecrets(change.from.path, folders.secrets))) {
      continue;
    }

    // 1. Roles change (LV5): reset all open watchers with non-empty watched sets (also falls through for direct watchers of `roles`).
    if (folders.roles !== null && change.id !== folders.roles && (change.path.includes(folders.roles) || change.from?.path.includes(folders.roles) === true)) {
      for (const w of watchers) {
        if (change.number <= w.since || !hasTargets(w)) continue;
        dirties.get(w)!.reset = true;
      }
      continue;
    }

    // 2. Groups change (LV5): member changes reset affected users; group/members structural changes reset all.
    // Does NOT `continue;` so direct watchers of `groups` / `members` also receive normal notices (section 5).
    if (folders.groups !== null && change.id !== folders.groups && (change.path.includes(folders.groups) || change.from?.path.includes(folders.groups) === true)) {
      const isMemberAtom = change.type === "atom.group.member" || change.was?.type === "atom.group.member";
      if (isMemberAtom) {
        const affected = new Set<Id>([change.name]);
        if (change.was && change.was.name !== change.name) affected.add(change.was.name);
        for (const w of watchers) {
          if (change.number <= w.since || !hasTargets(w)) continue;
          if (affected.has(w.user)) dirties.get(w)!.reset = true;
        }
        const touchesAdmins = folders.adminGroup !== null && (change.path.includes(folders.adminGroup) || change.from?.path.includes(folders.adminGroup) === true);
        if (touchesAdmins) {
          for (const u of affected) await notifyMarkerLoss(kernel, u, change.number, watchers, dirties, conns, global, folders);
        }
      } else if (change.kind === "removed" || change.kind === "moved" || change.was !== undefined) {
        for (const w of watchers) {
          if (change.number <= w.since || !hasTargets(w)) continue;
          dirties.get(w)!.reset = true;
        }
      }
    }

    // 3. RBAC change (LV5): grant lists and grants under `rbac`.
    // Does NOT `continue;` (except for secret-folder grant lists) so direct watchers of `rbac` also get section 5 notices.
    if (folders.rbac !== null && change.id !== folders.rbac && (change.path.includes(folders.rbac) || change.from?.path.includes(folders.rbac) === true)) {
      let targetId: Id | null = null;
      let listChangeKind: Change["kind"] | null = null;
      let grantNames: Id[] | null = null;
      if (change.parent_id === folders.rbac) {
        targetId = change.name;
        listChangeKind = change.kind;
      } else if (change.parent_id !== null) {
        const listPlace = await kernel.place(change.parent_id);
        targetId = listPlace?.name ?? null;
        grantNames = [change.name];
        if (change.was && change.was.name !== change.name) grantNames.push(change.was.name);
      }
      if (targetId !== null) {
        // W14 defense-in-depth: never notify for a grant list named for a secret folder or atom inside one.
        const targetPlace = await kernel.place(targetId);
        const targetPath = targetPlace ? splitPath(targetPlace.path) : null;
        if (folders.secrets.has(targetId) || (targetPath !== null && inSecrets(targetPath, folders.secrets))) {
          continue;
        }

        const grantMatches = async (w: WatcherTarget, conn: ConnBudget): Promise<boolean | null> => {
          if (grantNames === null) return false;
          for (const name of grantNames) {
            if (name === w.user) return true;
            const member = await isMemberCached(kernel, w.user, name, conn, global);
            if (member === null) return null;
            if (member) return true;
          }
          return false;
        };

        // (a) Watched atoms/subtrees at or below `<target>` (by recorded path), respecting P4 closing lists & budgets.
        const below = byRecordedPath.get(targetId);
        if (below !== undefined) {
          for (const { w, target } of below) {
            if (change.number <= w.since) continue;
            const dirty = dirties.get(w)!;
            if (dirty.reset) continue;
            const recPath = w.paths.get(target);
            if (recPath === undefined) continue;
            const targetIdx = recPath.indexOf(targetId);
            if (targetIdx === -1) continue;
            const conn = conns.get(w)!;
            const gov = await governingCached(kernel, target, conn, global);
            if (gov === undefined) {
              dirty.reset = true;
              continue;
            }
            if (gov !== null) {
              const govIdx = recPath.indexOf(gov);
              if (govIdx > targetIdx) continue;
            }
            const isListLifecycle = listChangeKind === "created" || listChangeKind === "removed";
            let matchedGrant: boolean | null = isListLifecycle;
            if (!matchedGrant) {
              matchedGrant = await grantMatches(w, conn);
              if (matchedGrant === null) {
                dirty.reset = true;
                continue;
              }
            }
            if (!matchedGrant) continue;
            markTarget(w, dirty, target);
            // Drop recorded path if no longer readable (prevents post-revocation wiretap).
            const ok = await stillReadable(kernel, w, target, conn, global, folders);
            if (ok === null) dirty.reset = true;
            else if (!ok) w.paths.delete(target);
          }
        }

        if (targetPlace !== null && targetPath !== null) {
          // (b) Watched `atoms` parent of `<target>` (requires get+list on parent, P20).
          if (targetPlace.parent_id !== null) {
            const parentWatchers = byAtom.get(targetPlace.parent_id);
            if (parentWatchers !== undefined) {
              for (const w of parentWatchers) {
                if (w.selfOnly || w.scope?.exact === true || change.number <= w.since) continue;
                const dirty = dirties.get(w)!;
                if (dirty.reset || dirty.atoms.has(targetPlace.parent_id)) continue;
                const conn = conns.get(w)!;
                const okP = await subtreeVisible(kernel, w, targetPlace.parent_id, [], conn, global);
                if (okP === null) {
                  dirty.reset = true;
                  continue;
                }
                if (!okP) continue;
                const isListLifecycle = listChangeKind === "created" || listChangeKind === "removed";
                let hit: boolean | null = isListLifecycle;
                if (!hit) {
                  hit = await grantMatches(w, conn);
                  if (hit === null) {
                    dirty.reset = true;
                    continue;
                  }
                }
                if (!hit) {
                  const canList = await canCheck(kernel, w, "atom.list", targetId, conn, global, targetPlace);
                  if (canList === null) {
                    dirty.reset = true;
                    continue;
                  }
                  hit = canList;
                }
                if (hit) dirty.atoms.add(targetPlace.parent_id);
              }
            }
          }

          // (b2) Watched `subtrees` ancestor strictly above `<target>`.
          for (let i = 0; i < targetPath.length - 1; i++) {
            const anc = targetPath[i]!;
            const subWatchers = bySubtree.get(anc);
            if (subWatchers === undefined) continue;
            const chain = targetPath.slice(i + 1, targetPath.length - 1);
            for (const w of subWatchers) {
              if (change.number <= w.since) continue;
              const dirty = dirties.get(w)!;
              if (dirty.reset || dirty.subtrees.has(anc)) continue;
              const conn = conns.get(w)!;
              const okSub = await subtreeVisible(kernel, w, anc, chain, conn, global);
              if (okSub === null) {
                dirty.reset = true;
                continue;
              }
              if (!okSub) continue;
              const isListLifecycle = listChangeKind === "created" || listChangeKind === "removed";
              let hit: boolean | null = isListLifecycle;
              if (!hit) {
                hit = await grantMatches(w, conn);
                if (hit === null) {
                  dirty.reset = true;
                  continue;
                }
              }
              if (!hit) {
                const canList = await canCheck(kernel, w, "atom.list", targetId, conn, global, targetPlace);
                if (canList === null) {
                  dirty.reset = true;
                  continue;
                }
                hit = canList;
              }
              if (hit) dirty.subtrees.add(anc);
            }
          }

          // (c) `roots` when `<target>` is a root (list creation notifies only when watcher can now list it).
          if (targetPlace.parent_id === null) {
            for (const w of rootsWatchers) {
              if (change.number <= w.since) continue;
              const dirty = dirties.get(w)!;
              if (dirty.reset || dirty.roots) continue;
              const conn = conns.get(w)!;
              let hit: boolean | null = listChangeKind === "removed";
              if (!hit) {
                hit = await grantMatches(w, conn);
                if (hit === null) {
                  dirty.reset = true;
                  continue;
                }
              }
              if (!hit) {
                const canList = await canCheck(kernel, w, "atom.list", targetId, conn, global, targetPlace);
                if (canList === null) {
                  dirty.reset = true;
                  continue;
                }
                hit = canList;
              }
              if (hit) dirty.roots = true;
            }
          }

          // (d) `apps` when `<target>` is `registry`, a scope, or an entry (depth <= 3).
          // Never blindly broadcast private registry grant-list creation/removal to unauthorized watchers!
          const regIdx = folders.registry === null ? -1 : targetPath.indexOf(folders.registry);
          const regDepth = regIdx === -1 ? -1 : targetPath.length - regIdx;
          if (regIdx !== -1 && regDepth >= 1 && regDepth <= 3 && appsWatchers.length > 0) {
            const hasAppMark =
              listChangeKind === "removed" && regDepth === 3
                ? (await kernel.namesOfChildren(targetId, 1, "app:")).some(n => n.startsWith("app:"))
                : false;
            for (const w of appsWatchers) {
              if (change.number <= w.since) continue;
              const dirty = dirties.get(w)!;
              if (dirty.reset || dirty.apps) continue;
              const conn = conns.get(w)!;
              let hit: boolean | null = await grantMatches(w, conn);
              if (hit === null) {
                dirty.reset = true;
                continue;
              }
              if (!hit) {
                const canGet = await canCheck(kernel, w, "atom.get", targetId, conn, global, targetPlace);
                if (canGet === null) {
                  dirty.reset = true;
                  continue;
                }
                hit = canGet;
              }
              if (!hit && listChangeKind === "created" && targetPlace.parent_id !== null) {
                // Closing list created on a child the watcher could previously read from its parent.
                const canParent = await canCheck(kernel, w, "atom.get", targetPlace.parent_id, conn, global);
                if (canParent === null) {
                  dirty.reset = true;
                  continue;
                }
                hit = canParent;
              }
              if (!hit && listChangeKind === "removed" && hasAppMark) {
                // Removing a grant list on an entry that actually holds an app:* mark may revoke an app.
                hit = true;
              }
              if (hit) dirty.apps = true;
            }
          }
        }
      }
    }

    // 4. User switched off or removed (LV5): check if they were an app/runs/flow marker.
    if (folders.users !== null && change.parent_id === folders.users && (change.kind === "removed" || change.kind === "updated")) {
      const userAtom = change.kind === "removed" ? null : await kernel.get(change.id);
      if (change.kind === "removed" || userAtom?.doc.off === true) {
        await notifyMarkerLoss(kernel, change.id, change.number, watchers, dirties, conns, global, folders);
      }
    }

    // 5. Normal atom changes (`created`, `updated`, `moved`, `removed`).
    const placeNow = change.kind === "removed" ? null : await kernel.place(change.id);

    if (change.kind === "created" || change.kind === "updated") {
      // 5a. Watched `atoms` containing `change.id` itself.
      const selfWatchers = byAtom.get(change.id);
      if (selfWatchers !== undefined) {
        for (const w of selfWatchers) {
          if (change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset || dirty.atoms.has(change.id)) continue;
          const conn = conns.get(w)!;
          const canGet = await canCheck(kernel, w, "atom.get", change.id, conn, global, placeNow, folders);
          if (canGet === null) {
            dirty.reset = true;
            continue;
          }
          if (canGet) {
            dirty.atoms.add(change.id);
            if (placeNow) w.paths.set(change.id, splitPath(placeNow.path));
            continue;
          }
          if (!w.getOnly && change.was !== undefined) {
            const canList = await canCheck(kernel, w, "atom.list", change.id, conn, global, placeNow, folders);
            if (canList === null) {
              dirty.reset = true;
              continue;
            }
            if (canList) {
              dirty.atoms.add(change.id);
              continue;
            }
          }
          // P18: `updated` flipping `system: false -> true` drops non-admin access; verify unreadable before notifying once & dropping path.
          if (change.kind === "updated" && placeNow?.system === 1 && w.paths.has(change.id)) {
            const ok = await stillReadable(kernel, w, change.id, conn, global, folders);
            if (ok === null) dirty.reset = true;
            else if (!ok) {
              dirty.atoms.add(change.id);
              w.paths.delete(change.id);
            }
          }
        }
      }

      // 5b. Watched `atoms` containing `change.parent_id`.
      if (change.parent_id !== null) {
        const parentWatchers = byAtom.get(change.parent_id);
        if (parentWatchers !== undefined) {
          for (const w of parentWatchers) {
            if (w.selfOnly || w.scope?.exact === true || change.number <= w.since) continue;
            const dirty = dirties.get(w)!;
            if (dirty.reset || dirty.atoms.has(change.parent_id)) continue;
            const conn = conns.get(w)!;
            const okP = await subtreeVisible(kernel, w, change.parent_id, [], conn, global);
            if (okP === null) {
              dirty.reset = true;
              continue;
            }
            if (!okP) continue;
            const okChild = await canCheck(kernel, w, "atom.list", change.id, conn, global, placeNow);
            if (okChild === null) {
              dirty.reset = true;
              continue;
            }
            if (okChild) dirty.atoms.add(change.parent_id);
          }
        }
      }

      // 5c. Watched `subtrees` containing any id on `change.path`.
      for (let i = 0; i < change.path.length; i++) {
        const subId = change.path[i]!;
        const subWatchers = bySubtree.get(subId);
        if (subWatchers === undefined) continue;
        const isRoot = subId === change.id;
        const chain = isRoot ? [] : change.path.slice(i + 1);
        for (const w of subWatchers) {
          if (w.scope?.exact === true || change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset || dirty.subtrees.has(subId)) continue;
          const conn = conns.get(w)!;
          let hit = false;
          if (isRoot) {
            const g = await canCheck(kernel, w, "atom.get", subId, conn, global, placeNow, folders);
            if (g === null) {
              dirty.reset = true;
              continue;
            }
            if (g) hit = true;
            if (!hit && change.was !== undefined) {
              const l = await canCheck(kernel, w, "atom.list", subId, conn, global, placeNow, folders);
              if (l === null) {
                dirty.reset = true;
                continue;
              }
              hit = l;
            }
            // P18: independent check (not else-if) so simultaneous rename + system:true flip notifies once & drops path.
            if (!hit && change.kind === "updated" && placeNow?.system === 1 && w.paths.has(subId)) {
              const ok = await stillReadable(kernel, w, subId, conn, global, folders);
              if (ok === null) {
                dirty.reset = true;
                continue;
              }
              if (!ok) {
                hit = true;
                w.paths.delete(subId);
              }
            }
          } else {
            const ok = await subtreeVisible(kernel, w, subId, chain, conn, global);
            if (ok === null) {
              dirty.reset = true;
              continue;
            }
            hit = ok;
          }
          if (hit) {
            dirty.subtrees.add(subId);
            queueGatewayRefresh(w, subId);
          }
        }
      }

      // 5d. `roots` (including `My Atoms` directory created/updated/renamed/retyped).
      if (change.parent_id === null) {
        for (const w of rootsWatchers) {
          if (change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset || dirty.roots) continue;
          const conn = conns.get(w)!;
          const ok = await canCheck(kernel, w, "atom.list", change.id, conn, global, placeNow);
          if (ok === null) {
            dirty.reset = true;
            continue;
          }
          if (ok) dirty.roots = true;
        }
      } else if (folders.userdirs !== null && change.parent_id === folders.userdirs && (change.type === "atom.user.directory" || change.was?.type === "atom.user.directory")) {
        for (const w of rootsWatchers) {
          if (change.number <= w.since) continue;
          if (change.name === w.user || change.was?.name === w.user) dirties.get(w)!.roots = true;
        }
      }
    } else if (change.kind === "moved") {
      // 5e. `moved` new place (same permission rule as `created`).
      if (change.parent_id !== null) {
        const newParentWatchers = byAtom.get(change.parent_id);
        if (newParentWatchers !== undefined) {
          for (const w of newParentWatchers) {
            if (w.selfOnly || change.number <= w.since) continue;
            const dirty = dirties.get(w)!;
            if (dirty.reset || dirty.atoms.has(change.parent_id)) continue;
            const conn = conns.get(w)!;
            const okP = await subtreeVisible(kernel, w, change.parent_id, [], conn, global);
            if (okP === null) {
              dirty.reset = true;
              continue;
            }
            if (!okP) continue;
            const okC = await canCheck(kernel, w, "atom.list", change.id, conn, global, placeNow);
            if (okC === null) {
              dirty.reset = true;
              continue;
            }
            if (okC) dirty.atoms.add(change.parent_id);
          }
        }
      }
      for (let i = 0; i < change.path.length; i++) {
        const subId = change.path[i]!;
        const subWatchers = bySubtree.get(subId);
        if (subWatchers === undefined) continue;
        const chain = subId === change.id ? [] : change.path.slice(i + 1);
        for (const w of subWatchers) {
          if (w.scope?.exact === true || change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset || dirty.subtrees.has(subId)) continue;
          const conn = conns.get(w)!;
          const ok = subId === change.id
            ? await canCheck(kernel, w, "atom.get", subId, conn, global, placeNow, folders)
            : await subtreeVisible(kernel, w, subId, chain, conn, global);
          if (ok === null) {
            dirty.reset = true;
            continue;
          }
          if (ok) {
            dirty.subtrees.add(subId);
            queueGatewayRefresh(w, subId);
          }
        }
      }
      if (change.parent_id === null) {
        for (const w of rootsWatchers) {
          if (change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset || dirty.roots) continue;
          const conn = conns.get(w)!;
          const ok = await canCheck(kernel, w, "atom.list", change.id, conn, global, placeNow);
          if (ok === null) {
            dirty.reset = true;
            continue;
          }
          if (ok) dirty.roots = true;
        }
      }

      // 5f. `moved` old place (`from`) — suppress if already hidden before the move:
      //  (i) own closing grant list & watcher cannot list it (P4, P21),
      // (ii) moved from root without its own grant list (unshared root, P1),
      // (iii) `system: true` child without own list where watcher lacked `system.list` on old parent (P18).
      const ownGov = placeNow !== null ? (await kernel.governing(change.id)) === change.id : false;
      const alreadyHiddenFrom = async (w: WatcherTarget, conn: ConnBudget, oldParentId: Id | null): Promise<boolean | null> => {
        if (ownGov) {
          const ok = await canCheck(kernel, w, "atom.list", change.id, conn, global, placeNow, folders);
          return ok === null ? null : !ok;
        }
        if (oldParentId === null && placeNow !== null) {
          // A root without its own grant list was governed by nothing (P1) -> hidden from everyone.
          return true;
        }
        if (placeNow?.system === 1 && oldParentId !== null) {
          if (!scopeAllows(w.scope, placeNow, "atom.list")) return true;
          const okSys = await canCheck(kernel, w, "system.list", oldParentId, conn, global);
          return okSys === null ? null : !okSys;
        }
        return false;
      };

      if (change.from !== undefined) {
        if (change.from.parent_id !== null) {
          const oldParentWatchers = byAtom.get(change.from.parent_id);
          if (oldParentWatchers !== undefined) {
            for (const w of oldParentWatchers) {
              if (w.selfOnly || w.scope?.exact === true || change.number <= w.since) continue;
              const dirty = dirties.get(w)!;
              if (dirty.reset || dirty.atoms.has(change.from.parent_id)) continue;
              const conn = conns.get(w)!;
              const okP = await subtreeVisible(kernel, w, change.from.parent_id, [], conn, global);
              if (okP === null) {
                dirty.reset = true;
                continue;
              }
              if (!okP) continue;
              const hidden = await alreadyHiddenFrom(w, conn, change.from.parent_id);
              if (hidden === null) {
                dirty.reset = true;
                continue;
              }
              if (!hidden) dirty.atoms.add(change.from.parent_id);
            }
          }
        }

        for (let i = 0; i < change.from.path.length - 1; i++) {
          const subId = change.from.path[i]!;
          const subWatchers = bySubtree.get(subId);
          if (subWatchers === undefined) continue;
          const chain = change.from.path.slice(i + 1, change.from.path.length - 1);
          for (const w of subWatchers) {
            if (change.number <= w.since) continue;
            const dirty = dirties.get(w)!;
            if (dirty.reset || dirty.subtrees.has(subId)) continue;
            const conn = conns.get(w)!;
            const ok = await subtreeVisible(kernel, w, subId, chain, conn, global);
            if (ok === null) {
              dirty.reset = true;
              continue;
            }
            if (!ok) continue;
            const hidden = await alreadyHiddenFrom(w, conn, change.from.parent_id);
            if (hidden === null) {
              dirty.reset = true;
              continue;
            }
            if (!hidden) {
              dirty.subtrees.add(subId);
              queueGatewayRefresh(w, subId);
            }
          }
        }

        if (change.from.parent_id === null) {
          for (const w of rootsWatchers) {
            if (change.number <= w.since) continue;
            const dirty = dirties.get(w)!;
            if (dirty.reset || dirty.roots) continue;
            const conn = conns.get(w)!;
            const hidden = await alreadyHiddenFrom(w, conn, null);
            if (hidden === null) {
              dirty.reset = true;
              continue;
            }
            if (!hidden) dirty.roots = true;
          }
        }
      }

      // `My Atoms` directory moved into or out of `userdirs`.
      if (folders.userdirs !== null && change.type === "atom.user.directory" && (change.parent_id === folders.userdirs || change.from?.parent_id === folders.userdirs)) {
        for (const w of rootsWatchers) {
          if (change.number <= w.since) continue;
          if (change.name === w.user) dirties.get(w)!.roots = true;
        }
      }

      // 5g. Watched atoms/subtrees whose recorded path lay at or below the moved atom (update + re-index, or drop path).
      const affected = byRecordedPath.get(change.id);
      if (affected !== undefined) {
        for (const { w, target } of affected) {
          if (change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset) continue;
          if (!w.paths.has(target)) continue;
          markTarget(w, dirty, target);
          const conn = conns.get(w)!;
          const ok = await stillReadable(kernel, w, target, conn, global, folders);
          if (ok === null) {
            dirty.reset = true;
            continue;
          }
          const tp = ok ? await kernel.place(target) : null;
          if (tp !== null) {
            const newPath = splitPath(tp.path);
            w.paths.set(target, newPath);
            indexRecordedPath(w, target, newPath);
          } else {
            w.paths.delete(target);
          }
        }
      }
    } else if (change.kind === "removed") {
      // 5h. `removed` parent (`atoms`), surviving subtree ancestors (`subtrees`), recorded descendants, `roots`.
      if (change.parent_id !== null) {
        const parentWatchers = byAtom.get(change.parent_id);
        if (parentWatchers !== undefined) {
          for (const w of parentWatchers) {
            if (w.selfOnly || w.scope?.exact === true || change.number <= w.since) continue;
            const dirty = dirties.get(w)!;
            if (dirty.reset || dirty.atoms.has(change.parent_id)) continue;
            const conn = conns.get(w)!;
            const ok = await subtreeVisible(kernel, w, change.parent_id, [], conn, global);
            if (ok === null) {
              dirty.reset = true;
              continue;
            }
            if (ok) dirty.atoms.add(change.parent_id);
          }
        }
      }
      for (let i = 0; i < change.path.length - 1; i++) {
        const subId = change.path[i]!;
        const subWatchers = bySubtree.get(subId);
        if (subWatchers === undefined) continue;
        const chain = change.path.slice(i + 1, change.path.length - 1);
        for (const w of subWatchers) {
          if (w.scope?.exact === true || change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset || dirty.subtrees.has(subId)) continue;
          const conn = conns.get(w)!;
          const ok = await subtreeVisible(kernel, w, subId, chain, conn, global);
          if (ok === null) {
            dirty.reset = true;
            continue;
          }
          if (ok) {
            dirty.subtrees.add(subId);
            queueGatewayRefresh(w, subId);
          }
        }
      }
      const affected = byRecordedPath.get(change.id);
      if (affected !== undefined) {
        for (const { w, target } of affected) {
          if (change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (!w.paths.has(target)) continue;
          markTarget(w, dirty, target);
          w.paths.delete(target);
        }
      }
      if (change.parent_id === null) {
        for (const w of rootsWatchers) {
          if (change.number <= w.since) continue;
          dirties.get(w)!.roots = true;
        }
      } else if (folders.userdirs !== null && change.parent_id === folders.userdirs && change.type === "atom.user.directory") {
        for (const w of rootsWatchers) {
          if (change.number <= w.since) continue;
          if (change.name === w.user) dirties.get(w)!.roots = true;
        }
      }
    }

    // 6. Registry changes for `apps: true` and watched `gateway` `subtrees` (LV5, SH7, SH16, GW14).
    if (folders.registry !== null && (change.path.includes(folders.registry) || change.from?.path.includes(folders.registry) === true)) {
      const regIdx = change.path.indexOf(folders.registry);
      const depthBelowReg = regIdx === -1 ? -1 : change.path.length - 1 - regIdx;
      const isAppMark =
        change.name.startsWith("app:") ||
        change.was?.name.startsWith("app:") === true ||
        change.name === "builtin:disabled" ||
        change.was?.name === "builtin:disabled";
      const isRunsMark = change.name.startsWith("runs:") || change.was?.name.startsWith("runs:") === true;
      const isYankedOrWithdrawn =
        change.name.startsWith("yanked:") ||
        change.name.startsWith("withdrawn:") ||
        change.was?.name.startsWith("yanked:") === true ||
        change.was?.name.startsWith("withdrawn:") === true;
      const isMark = isAppMark || isRunsMark || isYankedOrWithdrawn;
      const isVersion = depthBelowReg === 3 && !isMark;
      const isRemovedEntryOrScope = change.kind === "removed" && (depthBelowReg === 1 || depthBelowReg === 2);

      // 6a. `apps: true` watchers
      if ((depthBelowReg === 3 && (isAppMark || isYankedOrWithdrawn || isVersion)) || isRemovedEntryOrScope) {
        const permTarget = depthBelowReg === 3 ? change.path[regIdx + 2]! : (change.parent_id ?? folders.registry);
        for (const w of appsWatchers) {
          if (change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset || dirty.apps) continue;
          const conn = conns.get(w)!;
          const ok = await canCheck(kernel, w, "atom.get", permTarget, conn, global);
          if (ok === null) {
            dirty.reset = true;
            continue;
          }
          if (ok) dirty.apps = true;
        }
      }

      // 6b. Watched `gateway` `subtrees` hosts (GW14: requires `atom.get` on both host and entry!).
      if (gatewayWatchers.length > 0 && ((depthBelowReg === 3 && (isRunsMark || isYankedOrWithdrawn || isVersion)) || isRemovedEntryOrScope)) {
        const scopeId = depthBelowReg >= 1 ? change.path[regIdx + 1]! : null;
        const entryId = depthBelowReg >= 2 ? change.path[regIdx + 2]! : null;
        const scopePlace = scopeId ? await kernel.place(scopeId) : null;
        const entryPlace = entryId ? await kernel.place(entryId) : null;
        const entryRef =
          scopePlace !== null && entryPlace !== null
            ? `${scopePlace.name}/${entryPlace.name}`
            : scopePlace !== null && depthBelowReg === 2 && change.kind === "removed"
              ? `${scopePlace.name}/${change.name}`
              : null;
        const permTarget = entryPlace !== null ? entryPlace.id : (scopePlace !== null ? scopePlace.id : folders.registry);

        for (const w of gatewayWatchers) {
          if (change.number <= w.since) continue;
          const dirty = dirties.get(w)!;
          if (dirty.reset) continue;
          const conn = conns.get(w)!;
          for (const [hostId, tracked] of w.gatewayEntries) {
            if (dirty.subtrees.has(hostId)) continue;
            const matchesRef = tracked.capped || depthBelowReg === 1 || (entryRef !== null && tracked.entries.has(entryRef));
            if (!matchesRef) continue;
            const okHost = await canCheck(kernel, w, "atom.get", hostId, conn, global);
            if (okHost === null) {
              dirty.reset = true;
              break;
            }
            if (!okHost) continue;
            const okEntry = await canCheck(kernel, w, "atom.get", permTarget, conn, global);
            if (okEntry === null) {
              dirty.reset = true;
              break;
            }
            if (okEntry) dirty.subtrees.add(hostId);
          }
        }
      }
    }
  }

  // Refresh tracked gateway entries (deduplicated, cached per (user, scope, host), capped per pass).
  let rescans = 0;
  const rescanCache = new Map<string, GatewayTracked>();
  for (const [w, hostIds] of gatewayHostsToRefresh) {
    const dirty = dirties.get(w)!;
    if (dirty.reset) continue;
    const conn = conns.get(w)!;
    for (const hostId of hostIds) {
      const existing = w.gatewayEntries.get(hostId);
      if (!existing) continue;
      const cacheKey = JSON.stringify([w.user, w.scope?.permissions ?? null, w.scope?.atoms ?? null, w.scope?.exact === true, hostId]);
      const cached = rescanCache.get(cacheKey);
      if (cached) {
        w.gatewayEntries.set(hostId, cached);
        continue;
      }
      if (rescans >= GATEWAY_RESCANS_PER_PASS) {
        existing.capped = true;
        continue;
      }
      rescans++;
      const scanned = await scanGatewayHost(kernel, w, hostId, folders, conn, global);
      rescanCache.set(cacheKey, scanned);
      w.gatewayEntries.set(hostId, scanned);
    }
  }

  // AS10: live-only target-filtered asks matching (never called during `after` catch-up).
  if (asksTracker !== undefined && asksWatchers.length > 0) {
    await asksTracker.matchLive(kernel, changes, asksWatchers, dirties, conns, global, folders);
  }

  // AC6: live-only target-filtered activity matching (never called during `after` catch-up).
  if (activityTracker !== undefined && activityWatchers.length > 0) {
    await activityTracker.matchLive(kernel, changes, activityWatchers, dirties, conns, global, folders);
  }

  // Prune recorded paths for watchers receiving `reset` (e.g., from groups/roles/budget) so a client
  // that ignores `reset` cannot retain stale revoked paths for future moves/removals.
  for (const [w, dirty] of dirties) {
    if (dirty.reset) {
      w.paths.clear();
    } else if (!isDirty(dirty)) {
      dirties.delete(w);
    }
  }
  return dirties;
}

// AS10: target-filtered live updates for `watch: { asks: true }` on `GET /api/v1/watch`.
// Maintains a pre-change routing snapshot of active waiting asks and their `run.roles`
// mappings ONLY while at least one session watches `asks: true` (LV9: zero reads at idle).
// Emits bare `{ kind: "changed", asks: true, cursor }` strictly to `oldTargets ∪ newTargets`,
// spends zero permission checks on non-ask runs, handles every RN10 revocation vector, and is
// never replayed during `after` catch-up (keeping W14 absolute for all other watch targets).

import type { Change, Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { HELD_CALL, HELD_FOLDER } from "../agents/held";
import { AGENT, AGENT_FOLDER as AGENT_OWNER } from "../agents/kept";
import { runsOf as runsMarkOf } from "../registry/runs";
import { RUN, RUN_ENTRY, RUN_ROLES, runsOf, SOURCE } from "../runs/places";
import { parseRunRolesAtom, principalBounds, readRunRoles, resolveGroupSuffix, type PrincipalBounds, type RunRoles } from "../runs/roles";
import { runIn } from "../runs/said";
import type { ConnBudget, Dirty, Folders, GlobalBudget, WatcherTarget } from "./match";

const PAGE = 1000;

interface TrackedAsk {
  atomId: Id;
  folderId: Id;
  source: Id;
  sourcePath: Id[];
  by: Id;
  marker: Id | null;
  entry: Id;
  entryPath: Id[];
  version: string;
  of: readonly string[];
}

const versionKey = (entry: Id, version: string): string => `${entry}\0${version}`;
const splitPath = (path: string): Id[] => (path.length === 0 ? [] : path.split("/"));

/** Checks `isMember` through the shared LV10 budgets & cache; returns `null` if budget exhausted. */
async function isMemberBudgeted(kernel: KernelReader, user: Id, groupId: Id, conn: ConnBudget, global: GlobalBudget): Promise<boolean | null> {
  const key = JSON.stringify([user, groupId]);
  const cached = global.memberCache.get(key);
  if (cached !== undefined) return cached;
  if (conn.groups <= 0 || global.groups <= 0) return null;
  conn.groups--;
  global.groups--;
  const held = await kernel.isMember(user, groupId);
  global.memberCache.set(key, held);
  return held;
}

/** Checks whether `user` matches one principal target (`user:<id>` or `group:<id|urn>`) within LV10 budgets. */
async function principalMatchesBudgeted(
  kernel: KernelReader,
  user: Id,
  target: string,
  bounds: PrincipalBounds,
  conn: ConnBudget,
  global: GlobalBudget,
): Promise<boolean | null> {
  if (bounds.guestId !== null && user === bounds.guestId) return false;
  if (target.startsWith("user:")) {
    const id = target.slice(5);
    if (bounds.guestId !== null && id === bounds.guestId) return false;
    return id === user;
  }
  if (target.startsWith("group:")) {
    const groupId = await resolveGroupSuffix(kernel, target.slice(6), bounds);
    if (groupId === null) return false;
    return await isMemberBudgeted(kernel, user, groupId, conn, global);
  }
  return false;
}

/** Checks whether `user` matches `of` under `cfg` within LV10 budgets; returns `null` if budget exhausted. */
async function askMatchesBudgeted(
  kernel: KernelReader,
  user: Id,
  of: readonly string[],
  cfg: RunRoles | undefined,
  bounds: PrincipalBounds,
  conn: ConnBudget,
  global: GlobalBudget,
): Promise<boolean | null> {
  if (cfg === undefined) return false;
  for (const item of of) {
    if (item.startsWith("user:") || item.startsWith("group:")) {
      if (cfg.direct !== true) continue;
      const hit = await principalMatchesBudgeted(kernel, user, item, bounds, conn, global);
      if (hit === null) return null;
      if (hit) return true;
    } else if (cfg.roles !== undefined && Object.hasOwn(cfg.roles, item)) {
      for (const principal of cfg.roles[item]!) {
        const hit = await principalMatchesBudgeted(kernel, user, principal, bounds, conn, global);
        if (hit === null) return null;
        if (hit) return true;
      }
    }
  }
  return false;
}

export interface AskWatchTracker {
  /** Whether the snapshot is currently seeded (active while >= 1 session watches `asks: true`). */
  readonly active: boolean;
  /** Seeds active waiting asks and `run.roles` inside `handleWatch`'s `kernel.reading` (0 -> 1) at `atChange`. */
  seed(kernel: KernelReader, atChange: number): Promise<void>;
  /** Clears all tracked state when the last `asks: true` watcher leaves (1 -> 0, LV9). */
  clear(): void;
  /** Live-only matching pass (NEVER called on `after` catch-up). Updates snapshot and sets `dirty.asks` / `dirty.reset`. */
  matchLive(
    kernel: KernelReader,
    changes: readonly Change[],
    asksWatchers: readonly WatcherTarget[],
    dirties: Map<WatcherTarget, Dirty>,
    conns: Map<WatcherTarget, ConnBudget>,
    global: GlobalBudget,
    folders: Folders,
  ): Promise<void>;
}

export function createAskWatchTracker(): AskWatchTracker {
  let active = false;
  let seededAt = 0;
  /** Active waiting asks keyed by `run` atom ID. */
  const activeAsks = new Map<Id, TrackedAsk>();
  /** Pre-change `run.roles` keyed by `${entry}\0${version}`. */
  const versionRoles = new Map<string, RunRoles>();
  /** Maps `run.roles` atom ID -> `${entry}\0${version}` so removals find their key in O(1). */
  const rolesAtomToKey = new Map<Id, string>();
  /** Maps `run.entry` folder ID -> entry atom ID. */
  const entryFolderToEntry = new Map<Id, Id>();
  /** AG14: Maps `held.owner` folder ID -> owner user ID. */
  const heldFolderToOwner = new Map<Id, Id>();
  /** AG14: Currently waiting `atom.held_call` atom ID -> owner user ID. */
  const waitingHeld = new Map<Id, Id>();
  /** AG14: Maps `agent.owner` folder ID -> owner user ID (for live agent rename/stop notifications). */
  const agentFolderToOwner = new Map<Id, Id>();

  async function buildTracked(kernel: KernelReader, atomId: Id, folderId: Id, run: ReturnType<typeof runIn>): Promise<TrackedAsk> {
    const srcPlace = await kernel.place(run.source);
    const entryPlace = await kernel.place(run.entry);
    const mark = await runsMarkOf(kernel, run.entry, run.version);
    return {
      atomId,
      folderId,
      source: run.source,
      sourcePath: srcPlace ? splitPath(srcPlace.path) : [run.source],
      by: run.by,
      marker: mark?.mark.updated_by ?? null,
      entry: run.entry,
      entryPath: entryPlace ? splitPath(entryPlace.path) : [run.entry],
      version: run.version,
      of: [...run.ask!.of],
    };
  }

  function clear(): void {
    active = false;
    seededAt = 0;
    activeAsks.clear();
    versionRoles.clear();
    rolesAtomToKey.clear();
    entryFolderToEntry.clear();
    heldFolderToOwner.clear();
    waitingHeld.clear();
    agentFolderToOwner.clear();
  }

  async function seed(kernel: KernelReader, atChange: number): Promise<void> {
    clear();
    active = true;
    seededAt = atChange;
    const runs = await runsOf(kernel);
    if (runs !== null) {
      for (let after: string | undefined; ; ) {
        const names = await kernel.namesOfChildren(runs.id, PAGE, after);
        for (const name of names) {
          const folder = await kernel.child(runs.id, name);
          if (folder === null) continue;
          if (folder.type === RUN_ENTRY) {
            entryFolderToEntry.set(folder.id, name);
            for (let next: string | undefined; ; ) {
              const page = await kernel.children(folder.id, { limit: PAGE, ...(next === undefined ? {} : { after: next }) });
              for (const atom of page.atoms) {
                if (atom.type !== RUN_ROLES) continue;
                const parsed = parseRunRolesAtom(atom);
                const k = versionKey(name, atom.name);
                rolesAtomToKey.set(atom.id, k);
                if (parsed !== null) versionRoles.set(k, parsed);
              }
              if (page.next === null) break;
              next = page.next;
            }
          } else if (folder.type === SOURCE) {
            for (let next: string | undefined; ; ) {
              const page = await kernel.children(folder.id, { limit: PAGE, ...(next === undefined ? {} : { after: next }) });
              for (const atom of page.atoms) {
                if (atom.type !== RUN) continue;
                const run = runIn(atom);
                if (run.state === "waiting" && run.ask !== undefined) {
                  activeAsks.set(atom.id, await buildTracked(kernel, atom.id, folder.id, run));
                }
              }
              if (page.next === null) break;
              next = page.next;
            }
          }
        }
        if (names.length < PAGE) break;
        after = names.at(-1);
      }
    }

    // AG14: seed waiting held calls and owner folders so live notifications target strictly the owner.
    const heldRoot = await kernel.placeByUrn("held");
    if (heldRoot !== null) {
      for (let after: string | undefined; ; ) {
        const names = await kernel.namesOfChildren(heldRoot.id, PAGE, after);
        for (const ownerId of names) {
          const folder = await kernel.childPlace(heldRoot.id, ownerId);
          if (folder === null || folder.type !== HELD_FOLDER) continue;
          heldFolderToOwner.set(folder.id, ownerId);
          for (let next: string | undefined; ; ) {
            const page = await kernel.children(folder.id, { limit: PAGE, ...(next === undefined ? {} : { after: next }) });
            for (const atom of page.atoms) {
              if (atom.type === HELD_CALL && atom.doc.state === "waiting") {
                waitingHeld.set(atom.id, ownerId);
              }
            }
            if (page.next === null) break;
            next = page.next;
          }
        }
        if (names.length < PAGE) break;
        after = names.at(-1);
      }
    }

    const agentsRoot = await kernel.placeByUrn("agents");
    if (agentsRoot !== null) {
      for (let after: string | undefined; ; ) {
        const names = await kernel.namesOfChildren(agentsRoot.id, PAGE, after);
        for (const ownerId of names) {
          const folder = await kernel.childPlace(agentsRoot.id, ownerId);
          if (folder !== null && folder.type === AGENT_OWNER) {
            agentFolderToOwner.set(folder.id, ownerId);
          }
        }
        if (names.length < PAGE) break;
        after = names.at(-1);
      }
    }
  }

  async function matchLive(
    kernel: KernelReader,
    changes: readonly Change[],
    asksWatchers: readonly WatcherTarget[],
    dirties: Map<WatcherTarget, Dirty>,
    conns: Map<WatcherTarget, ConnBudget>,
    global: GlobalBudget,
    folders: Folders,
  ): Promise<void> {
    if (!active || asksWatchers.length === 0) return;
    const runsRoot = (await runsOf(kernel))?.id ?? null;
    const heldRoot = (await kernel.placeByUrn("held"))?.id ?? null;
    const agentsRoot = (await kernel.placeByUrn("agents"))?.id ?? null;
    const bounds = await principalBounds(kernel);

    const notifyOwner = (changeNumber: number, ownerId: Id): void => {
      for (const w of asksWatchers) {
        if (w.user !== ownerId || changeNumber <= (w.asksSince ?? w.since)) continue;
        const dirty = dirties.get(w)!;
        if (!dirty.reset) dirty.asks = true;
      }
    };

    const ownerHasWaitingHeld = (ownerId: Id): boolean => {
      for (const owner of waitingHeld.values()) {
        if (owner === ownerId) return true;
      }
      return false;
    };

    const notifyFor = async (changeNumber: number, of: readonly string[], cfgA: RunRoles | undefined, cfgB?: RunRoles | undefined): Promise<void> => {
      for (const w of asksWatchers) {
        if (changeNumber <= (w.asksSince ?? w.since)) continue;
        const dirty = dirties.get(w)!;
        if (dirty.reset || dirty.asks) continue;
        const conn = conns.get(w)!;
        let hit = await askMatchesBudgeted(kernel, w.user, of, cfgA, bounds, conn, global);
        if (hit === null) {
          dirty.reset = true;
          continue;
        }
        if (!hit && cfgB !== undefined && cfgB !== cfgA) {
          hit = await askMatchesBudgeted(kernel, w.user, of, cfgB, bounds, conn, global);
          if (hit === null) {
            dirty.reset = true;
            continue;
          }
        }
        if (hit) dirty.asks = true;
      }
    };

    const ensureRoles = async (entry: Id, version: string): Promise<RunRoles | undefined> => {
      const k = versionKey(entry, version);
      if (versionRoles.has(k)) return versionRoles.get(k);
      const live = await readRunRoles(kernel, entry, version);
      if (live !== null) versionRoles.set(k, live);
      return live ?? undefined;
    };

    for (const change of changes) {
      // AS10: skip historical changes already captured by `seed(kernel, seededAt)` (e.g. when a non-asks
      // watcher held an older `position` before the first `asks: true` watcher joined at `seededAt`).
      if (change.number <= seededAt) continue;

      // 1. Changes inside `runs` (secret folder, handled strictly for `asks: true` here and never leaking elsewhere).
      if (runsRoot !== null && change.path.includes(runsRoot)) {
        if (change.type === RUN) {
          const before = activeAsks.get(change.id);
          if (change.kind === "removed") {
            if (before === undefined) continue; // Non-ask run: zero permission checks!
            activeAsks.delete(change.id);
            await notifyFor(change.number, before.of, versionRoles.get(versionKey(before.entry, before.version)));
            continue;
          }
          const atom = await kernel.get(change.id);
          const run = atom !== null && atom.type === RUN ? runIn(atom) : null;
          const after = run !== null && run.state === "waiting" && run.ask !== undefined ? await buildTracked(kernel, atom!.id, atom!.parent_id!, run) : undefined;
          if (before === undefined && after === undefined) {
            // Same-batch create + answer: `run.asked` records the ask's targets without touching non-ask runs.
            if (change.kind === "created" && run !== null && run.asked !== undefined) {
              await notifyFor(change.number, run.asked, await ensureRoles(run.entry, run.version));
            }
            continue; // Non-ask run: zero permission checks!
          }
          if (after !== undefined) activeAsks.set(change.id, after);
          else activeAsks.delete(change.id);
          if (before !== undefined) {
            await notifyFor(change.number, before.of, versionRoles.get(versionKey(before.entry, before.version)));
          }
          if (after !== undefined) {
            await notifyFor(change.number, after.of, await ensureRoles(after.entry, after.version));
          }
          continue;
        }

        if (change.type === SOURCE && change.kind === "removed") {
          for (const [atomId, tracked] of [...activeAsks.entries()]) {
            if (tracked.folderId !== change.id) continue;
            activeAsks.delete(atomId);
            await notifyFor(change.number, tracked.of, versionRoles.get(versionKey(tracked.entry, tracked.version)));
          }
          continue;
        }

        if (change.type === RUN_ENTRY) {
          if (change.kind === "removed") {
            const entryId = entryFolderToEntry.get(change.id) ?? change.name;
            entryFolderToEntry.delete(change.id);
            // Notify any active asks of that entry using their pre-change cached roles, then clear cached roles for that entry.
            const prefix = `${entryId}\0`;
            for (const tracked of activeAsks.values()) {
              if (tracked.entry !== entryId) continue;
              await notifyFor(change.number, tracked.of, versionRoles.get(versionKey(tracked.entry, tracked.version)));
            }
            for (const k of [...versionRoles.keys()]) if (k.startsWith(prefix)) versionRoles.delete(k);
            for (const [aid, k] of [...rolesAtomToKey.entries()]) if (k.startsWith(prefix)) rolesAtomToKey.delete(aid);
          } else {
            entryFolderToEntry.set(change.id, change.name);
          }
          continue;
        }

        if (change.type === RUN_ROLES) {
          let k = rolesAtomToKey.get(change.id);
          if (k === undefined && change.parent_id !== null) {
            const entryId = entryFolderToEntry.get(change.parent_id) ?? (await kernel.place(change.parent_id))?.name;
            if (entryId !== undefined) {
              entryFolderToEntry.set(change.parent_id, entryId);
              k = versionKey(entryId, change.name);
            }
          }
          if (k === undefined) continue;
          const oldCfg = versionRoles.get(k);
          let newCfg: RunRoles | undefined;
          if (change.kind === "removed") {
            rolesAtomToKey.delete(change.id);
            versionRoles.delete(k);
          } else {
            rolesAtomToKey.set(change.id, k);
            newCfg = parseRunRolesAtom(await kernel.get(change.id)) ?? undefined;
            if (newCfg !== undefined) versionRoles.set(k, newCfg);
            else versionRoles.delete(k);
          }
          for (const tracked of activeAsks.values()) {
            if (versionKey(tracked.entry, tracked.version) !== k) continue;
            await notifyFor(change.number, tracked.of, oldCfg, newCfg);
          }
          continue;
        }
        continue;
      }

      // 1b. AG14: changes inside `held` (secret folder — strictly owner-only notifications, zero leaks, zero pruning noise).
      if (heldRoot !== null && change.path.includes(heldRoot)) {
        if (change.type === HELD_FOLDER) {
          if (change.kind === "removed") {
            const ownerId = heldFolderToOwner.get(change.id) ?? change.name;
            heldFolderToOwner.delete(change.id);
            let hadWaiting = false;
            for (const [hcId, owner] of [...waitingHeld.entries()]) {
              if (owner !== ownerId) continue;
              waitingHeld.delete(hcId);
              hadWaiting = true;
            }
            if (hadWaiting) notifyOwner(change.number, ownerId);
          } else {
            heldFolderToOwner.set(change.id, change.name);
          }
          continue;
        }
        if (change.type === HELD_CALL) {
          let ownerId = waitingHeld.get(change.id);
          if (ownerId === undefined && change.parent_id !== null) {
            ownerId = heldFolderToOwner.get(change.parent_id) ?? (await kernel.place(change.parent_id))?.name;
            if (ownerId !== undefined) heldFolderToOwner.set(change.parent_id, ownerId);
          }
          if (ownerId === undefined) continue;
          const wasWaiting = waitingHeld.has(change.id);
          let isWaiting = false;
          if (change.kind !== "removed") {
            const atom = await kernel.get(change.id);
            isWaiting = atom !== null && atom.type === HELD_CALL && atom.doc.state === "waiting";
          }
          if (isWaiting) waitingHeld.set(change.id, ownerId);
          else waitingHeld.delete(change.id);
          if (wasWaiting || isWaiting || change.kind === "created") {
            notifyOwner(change.number, ownerId);
          }
        }
        continue;
      }

      // 1c. AG14: changes inside `agents` (if the owner has waiting held calls, notify strictly that owner on rename/stop/removal).
      if (agentsRoot !== null && change.path.includes(agentsRoot)) {
        if (change.type === AGENT_OWNER) {
          if (change.kind === "removed") agentFolderToOwner.delete(change.id);
          else agentFolderToOwner.set(change.id, change.name);
          continue;
        }
        if (change.type === AGENT && change.parent_id !== null) {
          const ownerId = agentFolderToOwner.get(change.parent_id) ?? (await kernel.place(change.parent_id))?.name;
          if (ownerId !== undefined) {
            agentFolderToOwner.set(change.parent_id, ownerId);
            if (ownerHasWaitingHeld(ownerId)) notifyOwner(change.number, ownerId);
          }
        }
        continue;
      }

      if (activeAsks.size === 0) continue;

      // 2. Registry revocations (`runs:<version>`, `yanked:*`, `withdrawn:*`, version atom changes/removals,
      // renamed/retyped/moved marks, or removing/moving entry/scope).
      if (folders.registry !== null && (change.path.includes(folders.registry) || change.from?.path.includes(folders.registry) === true)) {
        const markPrefix = (name: string): string | null =>
          name.startsWith("runs:") ? "runs:" : name.startsWith("yanked:") ? "yanked:" : name.startsWith("withdrawn:") ? "withdrawn:" : null;
        const isMark = change.type === "registry.mark" || change.was?.type === "registry.mark";
        if (isMark) {
          const candidates: Array<{ parent: Id; name: string; prefix: string; live: boolean }> = [];
          const pNow = markPrefix(change.name);
          if (change.parent_id !== null && pNow !== null) {
            candidates.push({ parent: change.parent_id, name: change.name, prefix: pNow, live: change.kind !== "removed" && change.type === "registry.mark" });
          }
          if (change.was && change.was.name !== change.name) {
            const pWas = markPrefix(change.was.name);
            const wasParent = change.from?.parent_id ?? change.parent_id;
            if (wasParent !== null && pWas !== null) {
              candidates.push({ parent: wasParent, name: change.was.name, prefix: pWas, live: false });
            }
          }
          if (change.from?.parent_id && change.from.parent_id !== change.parent_id && pNow !== null) {
            candidates.push({ parent: change.from.parent_id, name: change.name, prefix: pNow, live: false });
          }
          for (const c of candidates) {
            const version = c.name.slice(c.prefix.length);
            const k = versionKey(c.parent, version);
            const cfg = versionRoles.get(k);
            const updatedMarker = c.prefix === "runs:" && c.live ? ((await runsMarkOf(kernel, c.parent, version))?.mark.updated_by ?? null) : undefined;
            for (const tracked of activeAsks.values()) {
              if (versionKey(tracked.entry, tracked.version) !== k) continue;
              if (updatedMarker !== undefined) tracked.marker = updatedMarker;
              await notifyFor(change.number, tracked.of, cfg);
            }
          }
        } else {
          for (const tracked of activeAsks.values()) {
            const touchesVersion =
              (change.parent_id === tracked.entry && change.name === tracked.version) ||
              (change.from?.parent_id === tracked.entry && (change.was?.name ?? change.name) === tracked.version);
            const touchesEntryPath = tracked.entryPath.includes(change.id);
            if (!touchesVersion && !touchesEntryPath) continue;
            if (change.kind === "moved" && touchesEntryPath) {
              const p = await kernel.place(tracked.entry);
              if (p !== null) tracked.entryPath = splitPath(p.path);
            }
            if (touchesVersion || change.kind === "removed" || change.kind === "moved") {
              await notifyFor(change.number, tracked.of, versionRoles.get(versionKey(tracked.entry, tracked.version)));
            }
          }
        }
        continue;
      }

      // 3. Group member changes (`groups`): `group/administrators` revokes writer or marker (RN10);
      // any other group revokes `run.by` if `run.by` held `atom.get` on `run.entry` through that group.
      if (folders.groups !== null && (change.path.includes(folders.groups) || change.from?.path.includes(folders.groups) === true)) {
        const isMemberAtom = change.type === "atom.group.member" || change.was?.type === "atom.group.member";
        if (isMemberAtom) {
          const touchesAdminGroup =
            folders.adminGroup !== null &&
            (change.path.includes(folders.adminGroup) || change.from?.path.includes(folders.adminGroup) === true);
          const affected = new Set<Id>([change.name]);
          if (change.was && change.was.name !== change.name) affected.add(change.was.name);
          for (const tracked of activeAsks.values()) {
            const hitsBy = affected.has(tracked.by);
            const hitsMarker = touchesAdminGroup && tracked.marker !== null && affected.has(tracked.marker);
            if (!hitsBy && !hitsMarker) continue;
            await notifyFor(change.number, tracked.of, versionRoles.get(versionKey(tracked.entry, tracked.version)));
          }
        }
        continue;
      }

      // 4. User switched off or removed (`users`, RN10: writer or marker switched off/removed).
      if (folders.users !== null && change.parent_id === folders.users && (change.kind === "removed" || change.kind === "updated")) {
        const userAtom = change.kind === "removed" ? null : await kernel.get(change.id);
        if (change.kind === "removed" || userAtom?.doc.off === true) {
          for (const tracked of activeAsks.values()) {
            if (tracked.by !== change.id && tracked.marker !== change.id) continue;
            await notifyFor(change.number, tracked.of, versionRoles.get(versionKey(tracked.entry, tracked.version)));
          }
        }
        continue;
      }

      // 5. RBAC change affecting an active ask's entry path (RN10: `run.by` losing `atom.get` on `run.entry`),
      // covering direct list edits, grant edits, renames, and moves out of a grant list.
      if (folders.rbac !== null && change.id !== folders.rbac && (change.path.includes(folders.rbac) || change.from?.path.includes(folders.rbac) === true)) {
        const targetIds = new Set<Id>();
        if (change.parent_id === folders.rbac) {
          targetIds.add(change.name);
          if (change.was && change.was.name !== change.name) targetIds.add(change.was.name);
        } else if (change.parent_id !== null) {
          const listName = (await kernel.place(change.parent_id))?.name;
          if (listName !== undefined) targetIds.add(listName);
        }
        if (change.from?.parent_id !== undefined && change.from.parent_id !== null && change.from.parent_id !== change.parent_id) {
          if (change.from.parent_id === folders.rbac) {
            targetIds.add(change.was?.name ?? change.name);
          } else {
            const fromListName = (await kernel.place(change.from.parent_id))?.name;
            if (fromListName !== undefined) targetIds.add(fromListName);
          }
        }
        if (targetIds.size > 0) {
          for (const tracked of activeAsks.values()) {
            if (!tracked.entryPath.some(id => targetIds.has(id))) continue;
            await notifyFor(change.number, tracked.of, versionRoles.get(versionKey(tracked.entry, tracked.version)));
          }
        }
        continue;
      }

      // 6. Source atom (or ancestor of source atom) removed or moved (RN10/RN14).
      if (change.kind === "removed" || change.kind === "moved") {
        for (const tracked of activeAsks.values()) {
          if (!tracked.sourcePath.includes(change.id)) continue;
          if (change.kind === "moved") {
            const p = await kernel.place(tracked.source);
            if (p !== null) tracked.sourcePath = splitPath(p.path);
          } else {
            await notifyFor(change.number, tracked.of, versionRoles.get(versionKey(tracked.entry, tracked.version)));
          }
        }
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

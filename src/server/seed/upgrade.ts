// How a store gets the seed and gains what later revisions of the seed add or change.
// See .justai/expert/contract/the-seed-upgrades.md (SU1 to SU9) and A52.

import { AtomError, DEPTH_LIMIT, type Atom, type Id, type JsonObject } from "../../../contract/model";
import { getIn, order, refPaths, setIn, type Snapshot, type SnapshotAtom } from "../../../contract/snapshot";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { KEPT } from "../changes";
import { holdsSealed } from "../key";
import { BUILTIN_SCOPE, BUILTIN_SCOPE_URN } from "../registry/names";
import type { Log } from "../serve";

/** SU5: the kinds that people own once a store has them. Every other kind is Atom's own. */
export const PEOPLES_KINDS = new Set([
  "atom.user",
  "atom.user.directory",
  "atom.group",
  "atom.group.member",
  "atom.rbac",
  "atom.rbac.user",
  "atom.rbac.group",
  "atom.settings",
]);

/** SU5: the people's kinds that are not grants, grant lists, or group members. */
export const PEOPLES_OTHER_KINDS = new Set(["atom.user", "atom.user.directory", "atom.group", "atom.settings"]);

/** P17, W17: the folders and roots of the seed that no request removes. */
const KEPT_SET = new Set<string>(KEPT);

export function isPeoplesKind(type: string): boolean {
  return PEOPLES_KINDS.has(type);
}

/** SU1: the revision of a seed snapshot, verified to be a whole number from 1. */
export function revisionOf(seed: Snapshot): number {
  if (typeof seed.revision !== "number" || !Number.isInteger(seed.revision) || seed.revision < 1) {
    throw new AtomError("store.failed", "seed has no valid revision");
  }
  return seed.revision;
}

/**
 * SU2: whether the store holds any user other than `user/root` and `user/guest`.
 * Uses O(1) index-only lookups (zero doc reads), catching users anywhere in the store.
 */
export async function hasOtherUsers(kernel: KernelReader): Promise<boolean> {
  const root = await kernel.placeByUrn("user/root");
  const guest = await kernel.placeByUrn("user/guest");
  const known = (root?.type === "atom.user" ? 1 : 0) + (guest?.type === "atom.user" ? 1 : 0);
  return await kernel.ofTypeAtLeast("atom.user", known + 1);
}

function normalizeStoreError(context: string, error: unknown): AtomError {
  if (
    error instanceof AtomError &&
    (error.code === "store.busy" || error.code === "store.too_new" || error.code === "store.closed" || error.code === "store.failed")
  ) {
    return error;
  }
  return new AtomError("store.failed", `${context}: ${error instanceof Error ? error.message : String(error)}`, error);
}

/**
 * A52, SU2: loads the seed whole into a store that no server has started yet, synchronously
 * inside one immediate write transaction, and records `seed_revision`. Never runs when the
 * store already has a fingerprint, a `seed_revision`, another user, or anything sealed.
 */
export async function loadSeedFresh(kernel: KernelWriter, seed: Snapshot, log: Log): Promise<{ created: number; updated: number } | null> {
  const target = revisionOf(seed);
  // Fast read check before taking a write lock on already-started stores.
  if ((await kernel.keyFingerprint()) !== null || (await kernel.seedRevision()) !== null) return null;

  let outcome: { created: number; updated: number } | null;
  try {
    outcome = await kernel.transaction(async tx => {
      if ((await tx.keyFingerprint()) !== null) return null;
      if ((await tx.seedRevision()) !== null) return null;
      if ((await hasOtherUsers(tx)) || (await holdsSealed(tx))) return null;

      const byLocal = new Map(seed.atoms.map(a => [a.id, a]));
      const types = typesOf(seed);
      const atoms = new Map<string, Atom>();
      let created = 0;
      let updated = 0;

      const real = (local: unknown): Id | undefined => (typeof local === "string" ? atoms.get(local)?.id : undefined);
      const resolveDoc = (atom: SnapshotAtom, withDeferred: boolean): JsonObject => {
        const doc = structuredClone(atom.doc);
        for (const path of refPaths(atom, types)) {
          if (path.deferred && !withDeferred) continue;
          const local = getIn(doc, path.name);
          if (local === undefined || local === null) continue;
          const id = real(local);
          if (!id) throw new AtomError("store.failed", `seed: '${atom.doc.name}' refers at '${path.name}' to '${String(local)}', which is not loaded`);
          setIn(doc, path.name, id);
        }
        return doc;
      };

      for (const local of order(seed.atoms)) {
        const atom = byLocal.get(local)!;
        const parent_id = atom.parent_id === null ? null : real(atom.parent_id);
        if (parent_id === undefined) throw new AtomError("store.failed", `seed: the parent of '${atom.doc.name}' is not loaded`);

        const doc = resolveDoc(atom, false);
        let stored = await tx.child(parent_id, doc.name as string);
        if (!stored) {
          stored = await tx.create({ parent_id, doc, config: atom.config, urn: atom.urn });
          created++;
        }
        atoms.set(local, stored);
      }

      for (const atom of seed.atoms) {
        const stored = atoms.get(atom.id)!;
        const doc = resolveDoc(atom, true);
        const same =
          Bun.deepEquals(stored.doc, doc) &&
          Bun.deepEquals(stored.config ?? null, atom.config ?? null) &&
          (stored.urn ?? null) === (atom.urn ?? null);
        if (same) continue;
        atoms.set(atom.id, await tx.update(stored.id, { doc, config: atom.config ?? null, urn: atom.urn ?? null }));
        updated++;
      }

      if (created + updated > 0) await tx.markLinkSweepNeeded();
      await tx.setSeedRevision(target);
      return { created, updated };
    });
  } catch (error) {
    throw normalizeStoreError("loading the seed failed", error);
  }

  if (outcome !== null && outcome.created + outcome.updated > 0) {
    log.info(`the seed: ${outcome.created} atoms made, ${outcome.updated} changed`);
  }
  return outcome;
}

/**
 * SU3: infers the seed revision of a store that has no `seed_revision` yet, strictly by urn
 * and type from atoms no request can remove: Atom's own types (T11) and kept folders/roots
 * (W17, P17). A store with none of them is at 0.
 */
export async function inferRevision(kernel: KernelReader, seed: Snapshot): Promise<number> {
  let highest = 0;
  for (const atom of seed.atoms) {
    if (!atom.urn || typeof atom.since !== "number") continue;
    const type = atom.doc.type as string;
    const isAtomType = type === "atom.type" && atom.urn.startsWith("type/");
    // FL10 (SU3): exclude `registry/avioos` so a pre-upgrade user-squatted scope cannot falsely raise an inferred revision.
    const isKeptFolder = KEPT_SET.has(atom.urn) && !PEOPLES_KINDS.has(type) && type !== "atom.role" && atom.urn !== BUILTIN_SCOPE_URN;
    if (!isAtomType && !isKeptFolder) continue;

    const found = await kernel.placeByUrn(atom.urn);
    if (found !== null && found.type === type && atom.since > highest) highest = atom.since;
  }
  return highest;
}

export interface UpgradeDetail {
  kind: "put_back" | "added_permission" | "made_permission" | "not_made" | "not_put_back" | "wrong_type";
  place: string;
  reason?: string;
}

export interface UpgradeResult {
  from: number;
  to: number;
  inferred: boolean;
  ahead: boolean;
  made: number;
  putBack: number;
  givenKeys: number;
  notMadeAgain: number;
  notMade: number;
  details: UpgradeDetail[];
}

/**
 * SU2 to SU7: brings a store behind the seed forward to `seed.revision` in one immediate
 * write transaction, called once the installation's key is found and matches (SU6).
 */
export async function upgradeSeed(kernel: KernelWriter, seed: Snapshot, log: Log): Promise<UpgradeResult> {
  const N = revisionOf(seed);

  // Fast lock-free read check: since `seed_revision` never decreases (SU6), an already-current
  // or ahead store needs no write lock on restart.
  const fastRev = await kernel.seedRevision();
  if (fastRev !== null && fastRev === N) {
    return { from: N, to: N, inferred: false, ahead: false, made: 0, putBack: 0, givenKeys: 0, notMadeAgain: 0, notMade: 0, details: [] };
  }
  if (fastRev !== null && fastRev > N) {
    log.info(`the seed: store is at revision ${fastRev}, ahead of this Atom's revision ${N}; left as it is`);
    return { from: fastRev, to: N, inferred: false, ahead: true, made: 0, putBack: 0, givenKeys: 0, notMadeAgain: 0, notMade: 0, details: [] };
  }

  const byId = new Map(seed.atoms.map(a => [a.id, a]));
  const types = typesOf(seed);
  const ordered = order(seed.atoms);

  let result: UpgradeResult;
  try {
    result = await kernel.transaction(async tx => {
      const storedRev = await tx.seedRevision();
      if (storedRev !== null && storedRev === N) {
        return { from: N, to: N, inferred: false, ahead: false, made: 0, putBack: 0, givenKeys: 0, notMadeAgain: 0, notMade: 0, details: [] };
      }
      if (storedRev !== null && storedRev > N) {
        return { from: storedRev, to: N, inferred: false, ahead: true, made: 0, putBack: 0, givenKeys: 0, notMadeAgain: 0, notMade: 0, details: [] };
      }

      const inferred = storedRev === null;
      const R = storedRev ?? (await inferRevision(tx, seed));
      if (R >= N) {
        if (storedRev === null && R === N) await tx.setSeedRevision(N);
        return { from: R, to: N, inferred, ahead: R > N, made: 0, putBack: 0, givenKeys: 0, notMadeAgain: 0, notMade: 0, details: [] };
      }

      const existing = new Map<string, Atom>();
      const wrongType = new Set<string>();
      const details: UpgradeDetail[] = [];

      // Resolve a seed atom's doc.name if it is a ref path (e.g. atom.rbac, atom.role.permission, atom.group.member).
      const nameRefPath = (atom: SnapshotAtom) => refPaths(atom, types).find(p => p.name === "name");
      const resolveName = (atom: SnapshotAtom, map: Map<string, Atom>): string | null => {
        const ref = nameRefPath(atom);
        if (!ref) return atom.doc.name as string;
        const local = atom.doc.name;
        if (typeof local !== "string") return null;
        return map.get(local)?.id ?? null;
      };

      // SU4: find existing seed atoms in topological order.
      // For atoms with `since > R`, only look up by urn (no place fallback for urn-bearing atoms),
      // or by place if urn-less and parent/name already exist in the store.
      for (const local of ordered) {
        const atom = byId.get(local)!;
        const since = atom.since ?? 1;
        const changed = atom.changed;
        const expectedType = atom.doc.type as string;
        const place = seedPlaceOf(atom, byId, types);

        let found: Atom | null = null;
        if (atom.urn !== null && atom.urn !== undefined) {
          found = await tx.byUrn(atom.urn);
          if (found === null && since <= R && changed !== undefined && changed > R) {
            // SU4 fallback: only when no atom holds the urn, since <= R, changed > R, AND the atom at place
            // has no urn of its own (never hijack an admin-owned atom carrying another custom urn).
            const parentId = atom.parent_id === null ? null : (existing.get(atom.parent_id)?.id ?? undefined);
            const name = parentId === undefined ? null : resolveName(atom, existing);
            if (parentId !== undefined && name !== null) {
              const candidate = await tx.child(parentId, name);
              if (candidate !== null && candidate.urn === null) found = candidate;
            }
          }
        } else {
          const parentId = atom.parent_id === null ? null : (existing.get(atom.parent_id)?.id ?? undefined);
          const name = parentId === undefined ? null : resolveName(atom, existing);
          if (parentId !== undefined && name !== null) {
            found = await tx.child(parentId, name);
          }
        }

        if (found !== null) {
          // FL10 (SU4): `registry/avioos` is recognized as the seed's atom only when created by the seed (`created_by === null`) with exact name `"@avioos"`.
          const isSeedBuiltinScope =
            atom.urn !== BUILTIN_SCOPE_URN || (found.created_by === null && found.name === BUILTIN_SCOPE);
          if (found.type === expectedType && isSeedBuiltinScope) {
            existing.set(local, found);
          } else {
            wrongType.add(local);
            details.push({ kind: "wrong_type", place, reason: found.type === expectedType ? "not created by seed" : "wrong type" });
          }
        }
      }

      // SU5 (a): determine which `since > R` atoms not already present as the seed's will be created,
      // iterating to a fixed point so transitive dependencies (including deferred references) and
      // people's-kinds ownership rules are exact before writing anything.
      const willCreate = new Set<string>();
      const skipReasons = new Map<string, string>();
      for (const local of ordered) {
        const atom = byId.get(local)!;
        const since = atom.since ?? 1;
        if (since <= R) continue;
        if (existing.has(local)) continue;
        if (wrongType.has(local)) {
          skipReasons.set(local, atom.urn !== null && atom.urn !== undefined ? "urn held by another type" : "place held by another type");
          continue;
        }
        willCreate.add(local);
      }

      const available = (id: string): boolean => existing.has(id) || willCreate.has(id);
      const isAncestorOrSelf = (ancId: string, nodeId: string): boolean => {
        let cur: string | null = nodeId;
        while (cur !== null) {
          if (cur === ancId) return true;
          cur = byId.get(cur)?.parent_id ?? null;
        }
        return false;
      };

      const plannedDepthOf = (localId: string): number => {
        let hops = 0;
        let cur: string | null = localId;
        const seen = new Set<string>();
        while (cur !== null && !seen.has(cur)) {
          seen.add(cur);
          const stored = existing.get(cur);
          if (stored) return stored.path.length + hops;
          hops++;
          cur = byId.get(cur)?.parent_id ?? null;
        }
        return hops;
      };

      const checkCreateReason = async (atom: SnapshotAtom): Promise<string | null> => {
        const type = atom.doc.type as string;

        // People's kinds ownership rules (SU5 a).
        if (type === "atom.rbac") {
          const target = atom.doc.name;
          if (typeof target !== "string" || !willCreate.has(target)) {
            return existing.has(String(target)) ? "would add a grant list to an atom the store had" : "grant list target not made";
          }
        } else if (type === "atom.rbac.user" || type === "atom.rbac.group") {
          if (atom.parent_id === null || !willCreate.has(atom.parent_id)) {
            return atom.parent_id !== null && existing.has(atom.parent_id)
              ? "would add a grant to a grant list the store had"
              : "grant list not made";
          }
        } else if (type === "atom.group.member") {
          const folder = atom.parent_id === null ? undefined : byId.get(atom.parent_id);
          const groupId = folder?.parent_id ?? null;
          if (atom.parent_id === null || !willCreate.has(atom.parent_id) || groupId === null || !willCreate.has(groupId)) {
            return groupId !== null && existing.has(groupId) ? "would add a member to a group the store had" : "group not made";
          }
        } else if (PEOPLES_OTHER_KINDS.has(type)) {
          if (atom.parent_id === null || !willCreate.has(atom.parent_id)) {
            return atom.parent_id !== null && existing.has(atom.parent_id)
              ? "parent already existed in the store"
              : "parent not made";
          }
        }

        // Parent dependency.
        if (atom.parent_id !== null && !available(atom.parent_id)) {
          return "parent missing";
        }

        // Defensive depth check in case a non-kept seed parent was moved near DEPTH_LIMIT (SU6).
        if (plannedDepthOf(atom.id) > DEPTH_LIMIT) {
          return "parent too deep";
        }

        // Type dependency (unless the type is or lies under the atom itself).
        const typeAtom = types.get(type);
        if (typeAtom !== undefined && !isAncestorOrSelf(atom.id, typeAtom.id) && !available(typeAtom.id)) {
          return "type missing";
        }

        // Explicit dependsOn & deferredDependsOn & all refPaths (deferred or not).
        for (const dep of atom.dependsOn) {
          if (!available(dep)) return "dependency missing";
        }
        for (const dep of atom.deferredDependsOn) {
          if (!available(dep)) return "reference missing";
        }
        for (const path of refPaths(atom, types)) {
          const local = getIn(atom.doc, path.name);
          if (typeof local === "string" && !available(local)) return "reference missing";
        }

        // Urn clash check (index-only).
        if (atom.urn !== null && atom.urn !== undefined && (await tx.placeByUrn(atom.urn)) !== null) {
          return "urn taken";
        }

        // Place clash check when parent already exists in the store (or root) and name is already known (index-only).
        const parentExists = atom.parent_id === null || existing.has(atom.parent_id);
        if (parentExists) {
          const parentId = atom.parent_id === null ? null : existing.get(atom.parent_id)!.id;
          const name = resolveName(atom, existing);
          if (name !== null && (await tx.childPlace(parentId, name)) !== null) {
            return "name taken at place";
          }
        }

        return null;
      };

      // Fixed-point pruning.
      let pruned = true;
      while (pruned) {
        pruned = false;
        for (const local of ordered) {
          if (!willCreate.has(local)) continue;
          const atom = byId.get(local)!;
          const reason = await checkCreateReason(atom);
          if (reason !== null) {
            willCreate.delete(local);
            skipReasons.set(local, reason);
            pruned = true;
          }
        }
      }

      // Write newly created atoms (Pass A: create with non-deferred refs; Pass B: deferred refs).
      const created = new Map<string, Atom>();
      const resolvedAll = new Map<string, Atom>(existing);

      const resolveAtomDoc = (atom: SnapshotAtom, map: Map<string, Atom>, withDeferred: boolean): JsonObject | null => {
        const doc = structuredClone(atom.doc);
        for (const path of refPaths(atom, types)) {
          if (path.deferred && !withDeferred) continue;
          const local = getIn(doc, path.name);
          if (local === undefined || local === null) continue;
          const target = typeof local === "string" ? map.get(local) : undefined;
          if (!target) return null;
          setIn(doc, path.name, target.id);
        }
        return doc;
      };

      let made = 0;
      for (const local of ordered) {
        if (!willCreate.has(local)) continue;
        const atom = byId.get(local)!;
        const parent_id = atom.parent_id === null ? null : resolvedAll.get(atom.parent_id)!.id;
        const doc = resolveAtomDoc(atom, resolvedAll, false);
        if (doc === null) throw new AtomError("store.failed", `seed upgrade: unresolved reference in ${atom.id}`);
        const stored = await tx.create({ parent_id, doc, config: atom.config, urn: atom.urn });
        created.set(local, stored);
        resolvedAll.set(local, stored);
        made++;

        const place = seedPlaceOf(atom, byId, types);
        if (atom.doc.type === "atom.role.permission" && atom.parent_id !== null && existing.has(atom.parent_id)) {
          details.push({ kind: "added_permission", place });
        } else if (inferred && atom.doc.type === "atom.permission") {
          details.push({ kind: "made_permission", place });
        }
      }

      // Pass B: fill in deferred references on newly created atoms.
      for (const local of ordered) {
        if (!created.has(local)) continue;
        const atom = byId.get(local)!;
        const hasDeferred = refPaths(atom, types).some(p => p.deferred);
        if (!hasDeferred) continue;
        const stored = created.get(local)!;
        const doc = resolveAtomDoc(atom, resolvedAll, true);
        if (doc === null) throw new AtomError("store.failed", `seed upgrade: unresolved deferred reference in ${atom.id}`);
        if (!Bun.deepEquals(stored.doc, doc)) {
          const updated = await tx.update(stored.id, { doc });
          created.set(local, updated);
          resolvedAll.set(local, updated);
        }
      }

      // Log skipped `since > R` atoms in deterministic seed order.
      let notMade = 0;
      for (const local of ordered) {
        const reason = skipReasons.get(local);
        if (reason === undefined) continue;
        notMade++;
        const atom = byId.get(local)!;
        details.push({ kind: "not_made", place: seedPlaceOf(atom, byId, types), reason });
      }

      // SU5 (c) & (d): update existing atoms with `changed > R`.
      let putBack = 0;
      let givenKeys = 0;
      for (const local of ordered) {
        const atom = byId.get(local)!;
        const since = atom.since ?? 1;
        const changed = atom.changed;
        if (since > R || changed === undefined || changed <= R) continue;
        const stored = existing.get(local);
        if (!stored) continue;

        const type = atom.doc.type as string;
        const place = seedPlaceOf(atom, byId, types);

        if (!PEOPLES_KINDS.has(type)) {
          // SU5 (c): Atom's own definition takes the seed's doc, config and urn,
          // never changing its stored name, type, or system mark.
          const resolvedDoc = resolveAtomDoc(atom, resolvedAll, true);
          if (resolvedDoc === null) {
            details.push({ kind: "not_put_back", place, reason: "reference missing" });
            continue;
          }
          resolvedDoc.name = stored.name;
          resolvedDoc.type = stored.type;
          if (stored.system) resolvedDoc.system = true;
          else delete resolvedDoc.system;

          const nextConfig = atom.config ?? null;
          const nextUrn = atom.urn ?? null;

          // Never throw if another atom unexpectedly holds `nextUrn`.
          if (nextUrn !== null && stored.urn !== nextUrn) {
            const holder = await tx.placeByUrn(nextUrn);
            if (holder !== null && holder.id !== stored.id) {
              details.push({ kind: "not_put_back", place, reason: "urn taken" });
              continue;
            }
          }

          const same =
            Bun.deepEquals(stored.doc, resolvedDoc) &&
            Bun.deepEquals(stored.config ?? null, nextConfig) &&
            (stored.urn ?? null) === nextUrn;
          if (!same) {
            const updated = await tx.update(stored.id, { doc: resolvedDoc, config: nextConfig, urn: nextUrn });
            existing.set(local, updated);
            resolvedAll.set(local, updated);
            putBack++;
            details.push({ kind: "put_back", place });
          }
        } else if (type === "atom.settings") {
          // SU5 (d): settings gain each key they lack, object by object, keeping every value they hold.
          const merged = addMissingKeys(stored.doc, atom.doc, true);
          if (merged.changed) {
            const updated = await tx.update(stored.id, { doc: merged.next });
            existing.set(local, updated);
            resolvedAll.set(local, updated);
            givenKeys++;
          }
        }
        // SU5 (e): other people's kinds are never changed.
      }

      // SU5 (b): count `since <= R` atoms that were removed by people and not made again.
      let notMadeAgain = 0;
      for (const local of ordered) {
        const atom = byId.get(local)!;
        const since = atom.since ?? 1;
        if (since <= R && !existing.has(local) && !wrongType.has(local)) {
          notMadeAgain++;
        }
      }

      if (made + putBack + givenKeys > 0) await tx.markLinkSweepNeeded();
      // SU5 (g): advance seed_revision to N inside the same transaction.
      await tx.setSeedRevision(N);

      return { from: R, to: N, inferred, ahead: false, made, putBack, givenKeys, notMadeAgain, notMade, details };
    });
  } catch (error) {
    throw normalizeStoreError("the seed upgrade failed", error);
  }

  // SU6 & SU7: logging after commit (never says anything a user or administrator named).
  if (result.ahead) {
    log.info(`the seed: store is at revision ${result.from}, ahead of this Atom's revision ${result.to}; left as it is`);
    return result;
  }
  if (result.from === result.to) return result;

  log.info(
    `the seed: revision ${result.from}${result.inferred ? " (inferred)" : ""} to ${result.to}: ` +
      `${result.made} made, ${result.putBack} put back, ${result.givenKeys} given keys, ` +
      `${result.notMadeAgain} not made again, ${result.notMade} not made`,
  );
  for (const d of result.details) {
    if (d.kind === "put_back") log.info(`the seed: put back ${d.place}`);
    else if (d.kind === "added_permission") log.info(`the seed: added permission ${d.place}`);
    else if (d.kind === "made_permission") log.info(`the seed: made permission ${d.place}`);
    else if (d.kind === "not_made") log.info(`the seed: not made ${d.place} (${d.reason})`);
    else if (d.kind === "not_put_back") log.info(`the seed: not put back ${d.place} (${d.reason})`);
    else if (d.kind === "wrong_type") log.info(`the seed: not the seed's ${d.place} (${d.reason})`);
  }

  return result;
}

/** SU5 (d): adds keys missing in `current` from `template`, object by object, keeping all existing values (arrays included). */
export function addMissingKeys(current: JsonObject, template: JsonObject, topLevel = true): { next: JsonObject; changed: boolean } {
  let changed = false;
  const next: JsonObject = { ...current };
  for (const [key, value] of Object.entries(template)) {
    if (topLevel && (key === "name" || key === "type" || key === "system")) continue;
    if (!Object.hasOwn(current, key)) {
      next[key] = structuredClone(value);
      changed = true;
    } else if (isPlainObject(current[key]) && isPlainObject(value)) {
      const sub = addMissingKeys(current[key] as JsonObject, value as JsonObject, false);
      if (sub.changed) {
        next[key] = sub.next;
        changed = true;
      }
    }
  }
  return { next, changed };
}

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function typesOf(seed: Snapshot): Map<string, SnapshotAtom> {
  return new Map(seed.atoms.filter(a => a.doc.type === "atom.type").map(a => [a.doc.name as string, a]));
}

/**
 * SU7: builds an atom's place and name strictly from the seed file itself, never from any
 * stored atom, so nothing an administrator or user named is ever logged.
 */
export function seedPlaceOf(atom: SnapshotAtom, byId: Map<string, SnapshotAtom>, types: Map<string, SnapshotAtom>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let cur: SnapshotAtom | undefined = atom;
  while (cur !== undefined && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.push(seedLabelOf(cur, byId, types));
    cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
  }
  return parts.reverse().join("/");
}

function seedLabelOf(atom: SnapshotAtom, byId: Map<string, SnapshotAtom>, types: Map<string, SnapshotAtom>): string {
  const nameRef = refPaths(atom, types).find(p => p.name === "name");
  if (nameRef && typeof atom.doc.name === "string") {
    const target = byId.get(atom.doc.name);
    if (target) return target.urn ?? String(target.doc.name);
  }
  return String(atom.doc.name);
}

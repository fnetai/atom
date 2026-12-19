// SU1, SU8: holds every change to `seed/system.yaml` to the rules of seed upgrades.

import { KEPT_OF_ADMINISTRATORS } from "../store/users";
import { createHash } from "node:crypto";
import type { JsonObject } from "../../../contract/model";
import type { Snapshot, SnapshotAtom } from "../../../contract/snapshot";
import { SECRET_FOLDERS } from "../atoms";
import { ATOMS_URNS, KEPT } from "../changes";
import { PEOPLES_KINDS, PEOPLES_OTHER_KINDS } from "./upgrade";

export interface SeedAtomFixture {
  parent_id: string | null;
  name: string;
  type: string;
  urn: string | null;
  since: number;
  changed?: number;
  digest: string;
}

export interface SeedRevisionFixture {
  revision: number;
  format: number;
  formats: Record<string, number>;
  atoms: Record<string, SeedAtomFixture>;
  signInSettings: JsonObject;
}

export interface SeedWidening {
  id: string;
  role: string;
  permission: string;
  revision: number;
  rule: string;
  why?: string;
}

export interface SeedWideningsFile {
  widenings: SeedWidening[];
}

/** Deterministic JSON serialization with sorted object keys for SU8 atom digests. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** SU8: SHA-256 digest of a seed atom's doc, config, and urn. */
export function seedAtomDigest(atom: Pick<SnapshotAtom, "doc" | "config" | "urn">): string {
  return createHash("sha256")
    .update(canonicalJson({ doc: atom.doc, config: atom.config ?? null, urn: atom.urn ?? null }))
    .digest("hex");
}

const SECRET_SET = new Set<string>(SECRET_FOLDERS);
const KEPT_SET = new Set<string>(KEPT);
/** Places where non-administrators or dedicated routes write arbitrary children (SU8). */
const NON_ADMIN_OR_DEDICATED_PLACES = new Set<string>(["registry", "userdirs", ...SECRET_FOLDERS]);

/**
 * SU1, SU8: validates `seed` against `fixture` (`src/server/fixtures/seed-revision.json`),
 * `widenings` (`seed/widenings.yaml`), and `currentFormat` (`FORMAT` in `src/kernel/store.ts`).
 * Returns a list of refusal messages; empty means every rule holds.
 */
export function validateSeed(
  seed: Snapshot,
  fixture: SeedRevisionFixture,
  widenings: readonly SeedWidening[],
  currentFormat: number,
  options: { allowedUnderOlderParent?: ReadonlySet<string> } = {},
): string[] {
  const errors: string[] = [];

  if (typeof seed.revision !== "number" || !Number.isInteger(seed.revision) || seed.revision < 1) {
    errors.push(`revision: must be a whole number from 1 (got ${String(seed.revision)})`);
    return errors;
  }
  const rev = seed.revision;

  // Validate fixture.formats monotonicity and consistency with fixture.format.
  const fixtureFmtAtRev = fixture.formats[String(fixture.revision)];
  if (fixtureFmtAtRev !== fixture.format) {
    errors.push(`fixture: format (${fixture.format}) does not match formats[${fixture.revision}] (${String(fixtureFmtAtRev)})`);
  }
  for (let r = 2; r <= fixture.revision; r++) {
    const prevF = fixture.formats[String(r - 1)];
    const currF = fixture.formats[String(r)];
    if (typeof prevF !== "number" || typeof currF !== "number" || currF < prevF) {
      errors.push(`fixture: formats[${r}] (${String(currF)}) must be >= formats[${r - 1}] (${String(prevF)})`);
    }
  }

  const byId = new Map<string, SnapshotAtom>();
  const seenUrns = new Set<string>();
  const seenSiblings = new Set<string>();
  for (const atom of seed.atoms) {
    if (byId.has(atom.id)) errors.push(`atom ${atom.id}: duplicate local id`);
    byId.set(atom.id, atom);
    if (atom.urn !== null && atom.urn !== undefined) {
      if (seenUrns.has(atom.urn)) errors.push(`atom ${atom.id}: duplicate urn '${atom.urn}'`);
      seenUrns.add(atom.urn);
    }
    const sibKey = `${atom.parent_id ?? ""}\0${String(atom.doc.name)}`;
    if (seenSiblings.has(sibKey)) errors.push(`atom ${atom.id}: duplicate sibling '${String(atom.doc.name)}' under parent '${String(atom.parent_id)}'`);
    seenSiblings.add(sibKey);
  }
  const typesByName = new Map(seed.atoms.filter(a => a.doc.type === "atom.type").map(a => [a.doc.name as string, a]));

  const isAncestorOrSelf = (ancId: string, nodeId: string): boolean => {
    const seen = new Set<string>();
    let cur: string | null = nodeId;
    while (cur !== null && !seen.has(cur)) {
      if (cur === ancId) return true;
      seen.add(cur);
      cur = byId.get(cur)?.parent_id ?? null;
    }
    return false;
  };

  // Detect any cycle in dependsOn.
  const visitState = new Map<string, 1 | 2>();
  const checkCycle = (id: string) => {
    const st = visitState.get(id);
    if (st === 1) {
      errors.push(`atom ${id}: cycle in dependsOn`);
      return;
    }
    if (st === 2) return;
    visitState.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dep)) checkCycle(dep);
    }
    visitState.set(id, 2);
  };
  for (const atom of seed.atoms) checkCycle(atom.id);

  // Build RBAC helper over the seed to check whether anyone other than administrators may write under a parent.
  const rbacByTarget = new Map<string, SnapshotAtom>();
  const rolePerms = new Map<string, Set<string>>();
  for (const a of seed.atoms) {
    if (a.doc.type === "atom.rbac" && typeof a.doc.name === "string") {
      rbacByTarget.set(a.doc.name, a);
    } else if (a.doc.type === "atom.role.permission" && a.parent_id !== null && typeof a.doc.name === "string") {
      const perm = byId.get(a.doc.name);
      if (perm) {
        let set = rolePerms.get(a.parent_id);
        if (!set) {
          set = new Set();
          rolePerms.set(a.parent_id, set);
        }
        set.add(String(perm.doc.name));
      }
    }
  }

  const canNonAdminWriteUnder = (parentId: string | null): boolean => {
    if (parentId === null) return true;
    const parent = byId.get(parentId);
    if (!parent) return true;

    let cur: SnapshotAtom | undefined = parent;
    const seen = new Set<string>();
    const chain: SnapshotAtom[] = [];
    while (cur !== undefined && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.urn !== null && cur.urn !== undefined && NON_ADMIN_OR_DEDICATED_PLACES.has(cur.urn)) return true;
      chain.push(cur);
      cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
    }

    let governing: SnapshotAtom | undefined;
    for (const node of chain) {
      const list = rbacByTarget.get(node.id);
      if (list) {
        governing = list;
        break;
      }
    }
    if (!governing) return true;

    for (const grant of seed.atoms) {
      if (grant.parent_id !== governing.id) continue;
      if (grant.doc.type !== "atom.rbac.group" && grant.doc.type !== "atom.rbac.user") continue;
      const grantee = typeof grant.doc.name === "string" ? byId.get(grant.doc.name) : undefined;
      if (grantee?.urn === KEPT_OF_ADMINISTRATORS[0]) continue;
      // `user/root` holds direct owner grants on `system` and `userdirs` in rev 1; only exempt `user/root` under `system`, not `userdirs` (already rejected above).
      if (grantee?.urn === "user/root" && governing.urn === "rbac/system") continue;
      const roleId = typeof grant.doc.role_id === "string" ? grant.doc.role_id : null;
      const perms = roleId ? rolePerms.get(roleId) : undefined;
      if (perms?.has("atom.create") || perms?.has("system.create")) return true;
    }
    return false;
  };

  let fileDiffersFromFixture = false;
  for (const id of Object.keys(fixture.atoms)) {
    if (!byId.has(id)) fileDiffersFromFixture = true;
  }

  for (const atom of seed.atoms) {
    const type = atom.doc.type as string;
    const urn = atom.urn ?? null;

    // 1. since and changed in range (SU1, SU8).
    if (typeof atom.since !== "number" || !Number.isInteger(atom.since) || atom.since < 1 || atom.since > rev) {
      errors.push(`atom ${atom.id} (${String(atom.doc.name)}): since must be an integer in 1..${rev}`);
    }
    if (atom.changed !== undefined) {
      if (typeof atom.changed !== "number" || !Number.isInteger(atom.changed) || typeof atom.since !== "number" || atom.changed <= atom.since || atom.changed > rev) {
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): changed must satisfy since < changed <= ${rev}`);
      }
      // 2. changed forbidden on people's kinds other than settings (SU8).
      if (PEOPLES_KINDS.has(type) && type !== "atom.settings") {
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): changed is not allowed on people's kind ${type}`);
      }
    }

    // 3. type in dependsOn (except where type is or lies under the atom itself).
    const typeAtom = typesByName.get(type);
    if (typeAtom !== undefined) {
      const excluded = isAncestorOrSelf(atom.id, typeAtom.id);
      const listed = atom.dependsOn.includes(typeAtom.id);
      if (!excluded && !listed) {
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): type ${type} (${typeAtom.id}) must be in dependsOn`);
      }
      if (excluded && listed) {
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): type ${type} (${typeAtom.id}) is or lies under it and must not be in dependsOn`);
      }
    }

    // 4. Urn cannot be one a request could give (W18, SU8).
    if (urn !== null && urn.includes("/") && !ATOMS_URNS.some(prefix => urn.startsWith(prefix))) {
      errors.push(`atom ${atom.id} (${String(atom.doc.name)}): urn '${urn}' is one a request could give (W18)`);
    }

    // 5. People's other kinds (user, group, directory, settings) added under an older parent (SU8).
    if (PEOPLES_OTHER_KINDS.has(type) && atom.parent_id !== null) {
      const parent = byId.get(atom.parent_id);
      if (
        parent &&
        typeof atom.since === "number" &&
        typeof parent.since === "number" &&
        atom.since > parent.since &&
        !options.allowedUnderOlderParent?.has(atom.id)
      ) {
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): ${type} cannot be added under an older parent (${parent.id})`);
      }
    }

    // 6. atom.role.permission for an earlier role must be in seed/widenings.yaml with a rule (SU8).
    if (type === "atom.role.permission" && atom.parent_id !== null) {
      const role = byId.get(atom.parent_id);
      const perm = typeof atom.doc.name === "string" ? byId.get(atom.doc.name) : undefined;
      if (role && typeof atom.since === "number" && typeof role.since === "number" && atom.since > role.since) {
        const roleKey = role.urn ?? String(role.doc.name);
        const permKey = perm ? (perm.urn ?? String(perm.doc.name)) : String(atom.doc.name);
        const listed = widenings.some(
          w => w.id === atom.id && w.role === roleKey && w.permission === permKey && w.revision === atom.since && typeof w.rule === "string" && w.rule.trim().length > 0,
        );
        if (!listed) {
          errors.push(`atom ${atom.id}: widening ${roleKey} with ${permKey} at revision ${atom.since} must be listed in seed/widenings.yaml with a rule`);
        }
      }
    }

    // 7. Unconditional SU8 checks for post-SU1 revisions (cannot be bypassed by updating fixture in the same PR).
    if (typeof atom.since === "number" && atom.since >= 13 && urn === null && canNonAdminWriteUnder(atom.parent_id)) {
      errors.push(`atom ${atom.id} (${String(atom.doc.name)}): new urn-less atom under a parent non-administrators may write to`);
    }
    if (typeof atom.since === "number" && atom.since >= 12 && urn !== null && (SECRET_SET.has(urn) || KEPT_SET.has(urn))) {
      const fmtNow = atom.since <= fixture.revision ? fixture.formats[String(atom.since)] : currentFormat;
      const fmtPrev = atom.since <= fixture.revision ? fixture.formats[String(atom.since - 1)] : fixture.format;
      if (typeof fmtNow !== "number" || typeof fmtPrev !== "number" || fmtNow <= fmtPrev) {
        errors.push(`atom ${atom.id} (${urn}): secret or kept folder at revision ${atom.since} requires a store format above ${String(fmtPrev)} (got ${String(fmtNow)})`);
      }
    }

    // 8. Comparison against seed-revision.json fixture (SU8).
    const digest = seedAtomDigest(atom);
    const prev = fixture.atoms[atom.id];
    if (!prev) {
      fileDiffersFromFixture = true;
      if (atom.since !== rev) {
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): added atom must have since === ${rev} (got ${String(atom.since)})`);
      }
      if (urn === null && canNonAdminWriteUnder(atom.parent_id)) {
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): new urn-less atom under a parent non-administrators may write to`);
      }
      if (urn !== null && (SECRET_SET.has(urn) || KEPT_SET.has(urn)) && currentFormat <= fixture.format) {
        errors.push(`atom ${atom.id} (${urn}): new secret or kept folder requires a store format above ${fixture.format} (got ${currentFormat})`);
      }
    } else {
      if (atom.since !== prev.since) {
        fileDiffersFromFixture = true;
        errors.push(`atom ${atom.id}: since changed from ${prev.since} to ${String(atom.since)}`);
      }
      if (atom.doc.name !== prev.name) {
        fileDiffersFromFixture = true;
        errors.push(`atom ${atom.id}: renamed from '${prev.name}' to '${String(atom.doc.name)}' (remove and add a new atom instead)`);
      }
      if (type !== prev.type) {
        fileDiffersFromFixture = true;
        errors.push(`atom ${atom.id}: retyped from '${prev.type}' to '${type}' (remove and add a new atom instead)`);
      }
      if ((atom.parent_id ?? null) !== prev.parent_id) {
        fileDiffersFromFixture = true;
        errors.push(`atom ${atom.id}: moved from parent '${String(prev.parent_id)}' to '${String(atom.parent_id)}'`);
      }
      if (prev.urn !== null && urn !== prev.urn) {
        fileDiffersFromFixture = true;
        errors.push(`atom ${atom.id}: urn changed from '${prev.urn}' to '${String(urn)}'`);
      }
      if (prev.urn === null && urn !== null && (SECRET_SET.has(urn) || KEPT_SET.has(urn)) && currentFormat <= fixture.format) {
        errors.push(`atom ${atom.id} (${urn}): giving a secret or kept urn requires a store format above ${fixture.format} (got ${currentFormat})`);
      }
      if (digest !== prev.digest) {
        fileDiffersFromFixture = true;
        if (atom.changed !== rev) {
          errors.push(`atom ${atom.id} (${String(atom.doc.name)}): digest changed without changed === ${rev} (got ${String(atom.changed)})`);
        }
      } else if (atom.changed !== prev.changed) {
        fileDiffersFromFixture = true;
        errors.push(`atom ${atom.id} (${String(atom.doc.name)}): changed mark altered from ${String(prev.changed)} to ${String(atom.changed)} while digest is unchanged`);
      }
    }
  }

  if (fileDiffersFromFixture && rev <= fixture.revision) {
    errors.push(`seed differs from fixture without a higher revision (seed ${rev} <= fixture ${fixture.revision})`);
  }

  // 9. New or modified keys in settings/sign-in must not enable another sign-in way or allow more tries (SU8, A44).
  const signIn = seed.atoms.find(a => a.urn === "settings/sign-in");
  if (signIn && fixture.signInSettings) {
    checkSignInSettingsDiff(fixture.signInSettings, signIn.doc, [], errors);
  }

  return errors;
}

function checkSignInSettingsDiff(prev: JsonObject, next: JsonObject, path: string[], errors: string[]): void {
  for (const [key, value] of Object.entries(next)) {
    if (path.length === 0 && (key === "name" || key === "type" || key === "system")) continue;
    const here = [...path, key];
    if (!Object.hasOwn(prev, key)) {
      checkNewSignInKey(here, value, errors);
    } else if (isPlainObject(prev[key]) && isPlainObject(value)) {
      checkSignInSettingsDiff(prev[key] as JsonObject, value as JsonObject, here, errors);
    } else if (!Bun.deepEquals(prev[key], value)) {
      checkModifiedSignInKey(here, prev[key], value, errors);
    }
  }
}

function checkModifiedSignInKey(path: string[], prevValue: unknown, nextValue: unknown, errors: string[]): void {
  const joined = path.join(".");
  if (path[0] === "ways") {
    if (typeof prevValue !== typeof nextValue || (prevValue === false && nextValue !== false)) {
      errors.push(`settings/sign-in: existing key '${joined}' cannot be turned on or change type (${JSON.stringify(prevValue)} -> ${JSON.stringify(nextValue)})`);
    }
    return;
  }
  if (path[0] === "tries") {
    if (typeof prevValue !== "number" || typeof nextValue !== "number" || !Number.isFinite(nextValue)) {
      errors.push(`settings/sign-in: existing key '${joined}' must remain a finite number`);
      return;
    }
    const leaf = path[path.length - 1];
    if (leaf === "free" && nextValue > prevValue) {
      errors.push(`settings/sign-in: existing key '${joined}' cannot increase free tries (${prevValue} -> ${nextValue})`);
    } else if ((leaf === "first_wait_seconds" || leaf === "longest_wait_seconds") && nextValue < prevValue) {
      errors.push(`settings/sign-in: existing key '${joined}' cannot decrease wait duration (${prevValue} -> ${nextValue})`);
    }
    return;
  }
  if (isPlainObject(prevValue) !== isPlainObject(nextValue)) {
    errors.push(`settings/sign-in: existing key '${joined}' cannot change object shape`);
  }
}

function checkNewSignInKey(path: string[], value: unknown, errors: string[]): void {
  const joined = path.join(".");
  if (path[0] === "ways") {
    // A44: a sign-in way is on only when true; every new key under `ways` must strictly be `false`.
    if (value !== false) {
      errors.push(`settings/sign-in: new key '${joined}' must be false so it does not turn a sign-in way on (got ${JSON.stringify(value)})`);
    }
    return;
  }
  if (path[0] === "tries") {
    // Fail closed for new keys under `tries`: reject objects, arrays, strings, true, non-finite numbers, and positive numbers.
    if (value !== false && value !== 0) {
      errors.push(`settings/sign-in: new key '${joined}' must not let people try more often than without it (got ${JSON.stringify(value)})`);
    }
    return;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      errors.push(`settings/sign-in: new key '${joined}' cannot be an empty object`);
      return;
    }
    for (const [k, v] of entries) checkNewSignInKey([...path, k], v, errors);
    return;
  }
  if (value === true) {
    errors.push(`settings/sign-in: new key '${joined}' must not default to true`);
  }
}

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

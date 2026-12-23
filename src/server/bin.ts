// #297: Bin domain logic and session-only HTTP routes (`/api/v1/me/bin*`, `/api/v1/bin*`, `/api/v1/bin/:id/undo`).
// All Bin doors are session-only (A34), CSRF-guarded on mutations (W11), and refuse `Origin: null` pre-auth in `serve.ts`.

import { AtomError, DEPTH_LIMIT, NAME_LIMIT, PAGE_LIMIT, type Atom, type Id, type JsonObject, type PageRequest } from "../../contract/model";
import {
  BIN_MAX_ATOMS,
  BIN_MAX_BYTES,
  BIN_OWNER_MAX_BYTES,
  BIN_OWNER_MAX_ENTRIES,
  BIN_PURGE_MAX_ATOMS,
  BIN_PURGE_MAX_BYTES,
  BIN_RETENTION_MS,
  BIN_UNDO_MS,
  FORMER_SHARES_MAX,
  type BinEntry,
  type BinGrantRow,
  type BinLimits,
  type BulkAtomInsert,
  type BulkGrantInsert,
  type BulkGrantListInsert,
} from "../kernel/format14";
import type { Kernel, KernelReader, KernelWriter } from "../kernel/kernel";
import { newId, readConfig, readDoc, SEPARATOR } from "../kernel/rules";
import { isActiveAdministrator } from "./activity/access";
import { seenBy, type Seen } from "./agents/seen";
import { askedBy, may, type Asker } from "./asker";
import { out, readable, type AskerOf } from "./atoms";
import { ATOMS_URNS, changing, listOf, mayDo, type Guard } from "./changes";
import { DIRECTORY, directoryOf } from "./directory";
import { addressAsLeft, type Gateway } from "./gateway/written";
import { answer, failure, STATUS, type Log, type Routes } from "./serve";
import { iso, USER } from "./store/folders";
import { directoryOwnerOf, isAdminGroup, strictGrantListGrants } from "./store/users";
import { triggerAsLeft } from "./triggers/written";
import { validateBulkSubtree, type BulkTypeEntry } from "./types/check";

const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";
const GRANT_TO_GROUP = "atom.rbac.group";

const DISALLOWED_BIN_TYPES = new Set<string>([
  DIRECTORY,
  USER,
  "atom.recovery",
  "atom.agent",
  "atom.held_call",
  GRANT_LIST,
  GRANT_TO_USER,
  GRANT_TO_GROUP,
]);

/** W18: whether a URN is reserved by Atom (no slash, or one of Atom's reserved prefixes). */
export function isReservedUrn(urn: string): boolean {
  return !urn.includes("/") || ATOMS_URNS.some(prefix => urn.startsWith(prefix));
}

/**
 * #297: whether `parent` is a disallowed destination for Undo, Restore, or Copy
 * (secret folders, `system` subtree, `registry`, `recoveries`, `rbac`, `group/authenticated/members`, or `userdirs` itself).
 */
export async function isDisallowedBulkParent(kernel: KernelReader, parent: Atom | null): Promise<boolean> {
  if (parent === null) return false;
  if (await (await out(kernel)).ofReach(parent)) return true;
  for (const urn of ["system", "registry", "recoveries", "rbac", "group/authenticated/members"] as const) {
    const place = await kernel.placeByUrn(urn);
    if (place !== null && (parent.id === place.id || parent.path.includes(place.id))) return true;
  }
  const userdirs = await kernel.placeByUrn("userdirs");
  if (userdirs !== null && parent.id === userdirs.id) return true;
  return false;
}

/** #297: checks whether an atom's root metadata disqualifies it from entering the Bin. */
async function isRootIneligibleForBin(kernel: KernelReader, atom: Atom): Promise<boolean> {
  if (atom.system) return true;
  if (DISALLOWED_BIN_TYPES.has(atom.type)) return true;
  if (atom.urn !== null && isReservedUrn(atom.urn)) return true;
  if (await (await out(kernel)).ofReach(atom)) return true;
  if ((await listOf(kernel, atom)) !== null) return true;
  const system = await kernel.placeByUrn("system");
  if (system !== null && (atom.id === system.id || atom.path.includes(system.id))) return true;
  const userdirs = await kernel.placeByUrn("userdirs");
  if (userdirs !== null && atom.id === userdirs.id) return true;
  return false;
}

/**
 * #297: attempts to move an already-authorized atom subtree to the Bin.
 * - Returns `{ removed, bin }` when moved to the Bin.
 * - Returns `null` when `binMode === "auto"` and the atom is ineligible or exceeds Bin size limits (caller permanently deletes).
 * - Throws `bin.not_allowed` / `bin.too_large` when `binMode === "required"` and ineligible/oversize.
 * - Throws `bin.full` when eligible but the owner's Bin quota (10,000 entries / 256 MiB) is reached.
 */
export async function tryMoveAtomToBin(
  tx: KernelWriter,
  asker: Asker,
  atom: Atom,
  binMode: "auto" | "required",
  nowMs: number,
  limits?: BinLimits,
): Promise<{ removed: number; bin: Id } | null> {
  if (await isRootIneligibleForBin(tx, atom)) {
    if (binMode === "required") throw new AtomError("bin.not_allowed");
    return null;
  }

  const stats = await tx.subtreeBinStats(atom.id, BIN_MAX_ATOMS, BIN_MAX_BYTES);
  if (stats === null) throw new AtomError("atom.not_found");
  if (stats.exceeded) {
    if (binMode === "required") throw new AtomError("bin.too_large");
    return null;
  }
  if (stats.hasSystem || stats.hasUserDir || stats.urns.some(u => isReservedUrn(u))) {
    if (binMode === "required") throw new AtomError("bin.not_allowed");
    return null;
  }

  // Snapshot every grant list and its grants in the subtree before removal.
  const grants: BinGrantRow[] = [];
  let shareCount = 0;
  const listed = await tx.listedBelow(atom.id, BIN_MAX_ATOMS + 1);
  const rbac = await tx.placeByUrn("rbac");
  if (rbac !== null && listed.length > 0) {
    for (const listedAtomId of listed) {
      const listAtom = await tx.child(rbac.id, listedAtomId);
      if (listAtom === null || listAtom.type !== GRANT_LIST) continue;
      // Record the presence of the grant list itself (Undo preserves empty lists because presence restricts).
      grants.push({ atomId: listedAtomId, kind: "list", principalId: "", roleId: "" });
      let after: string | undefined;
      do {
        const page = await tx.children(listAtom.id, { limit: PAGE_LIMIT, after });
        for (const grant of page.atoms) {
          const roleId = typeof grant.doc.role_id === "string" ? grant.doc.role_id : "";
          if (grant.type === GRANT_TO_USER) {
            grants.push({ atomId: listedAtomId, kind: "user", principalId: grant.name, roleId });
            shareCount++;
          } else if (grant.type === GRANT_TO_GROUP) {
            grants.push({ atomId: listedAtomId, kind: "group", principalId: grant.name, roleId });
            if (!(await isAdminGroup(tx, grant.name))) shareCount++;
          }
        }
        after = page.next ?? undefined;
      } while (after !== undefined);
    }
  }

  const ownerId = await directoryOwnerOf(tx, atom.path);
  const binId = newId();
  const res = await tx.moveToBin({
    atomId: atom.id,
    binId,
    ownerId,
    by: asker.user,
    byVia: asker.agent?.id ?? null,
    byAllowedBy: asker.agent?.allowed_by ?? null,
    fromParent: atom.parent_id,
    name: atom.name,
    rootId: atom.id,
    rootType: atom.type,
    at: nowMs,
    atoms: stats.atoms,
    bytes: stats.bytes,
    grants,
    shareCount,
    asked: askedBy(asker),
    limits,
  });
  return { removed: res.removed, bin: res.binId };
}

/** #297: formats a Bin entry for API answers, applying AG12 visibility to `by_via`. */
function shownBinEntry(entry: BinEntry, asker: Asker, isAdmin: boolean): JsonObject {
  const outEntry: JsonObject = {
    id: entry.id,
    owner_id: entry.ownerId,
    was_owner: entry.wasOwner,
    by: entry.by,
    from_parent: entry.fromParent,
    name: entry.name,
    root_id: entry.rootId,
    root_type: entry.rootType,
    deleted_at: iso(entry.at),
    expires_at: iso(entry.at + BIN_RETENTION_MS),
    atoms: entry.atoms,
    bytes: entry.bytes,
    share_count: entry.shareCount,
  };
  if (entry.byVia !== null) {
    const canSeeAgent = isAdmin || (asker.agent === undefined && asker.how !== "guest" && entry.by === asker.user);
    outEntry.by_via = canSeeAgent ? entry.byVia : true;
  }
  return outEntry;
}

/** #297: constructs a UTF-8 safe `"Name 2"`, `"Name 3"`, ... sibling name within `NAME_LIMIT` bytes. */
function numberedSiblingName(base: string, n: number): string {
  const suffix = ` ${n}`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const maxBaseBytes = NAME_LIMIT - suffixBytes;
  if (Buffer.byteLength(base, "utf8") <= maxBaseBytes) return `${base}${suffix}`;
  // Trim on whole UTF-16 code points so we never split a surrogate pair or exceed maxBaseBytes.
  let trimmed = "";
  let used = 0;
  for (const ch of base) {
    const bytes = Buffer.byteLength(ch, "utf8");
    if (used + bytes > maxBaseBytes) break;
    trimmed += ch;
    used += bytes;
  }
  return `${trimmed}${suffix}`;
}

export interface FormerShare {
  atom_id: Id;
  kind: "user" | "group";
  principal_id: Id;
  role_id: Id;
  principal_name?: string;
  role_name?: string;
}

export interface UndoResult {
  atom: Seen;
  atoms: number;
}

export interface RestoreResult {
  atom: Seen;
  atoms: number;
  moved_to_my_atoms: boolean;
  renamed: boolean;
  former_shares: FormerShare[];
  former_shares_more: boolean;
}

/**
 * #297: Undo a Bin entry for its deleter within 10 minutes into its exact original `from_parent` and `name`.
 * Restores grant lists at every depth as they were, omitting any grant whose user/group/role is gone,
 * while always restoring the `atom.rbac` list atom itself even if empty (its presence restricts).
 */
export async function undoBinEntry(
  tx: KernelWriter,
  asker: Asker,
  gateway: Gateway,
  binId: Id,
  nowMs: number,
): Promise<UndoResult> {
  const entry = await tx.getBinEntry(binId, nowMs);
  if (entry === null || entry.by !== asker.user) throw new AtomError("atom.not_found");
  if (nowMs - entry.at > BIN_UNDO_MS) throw new AtomError("bin.not_allowed");

  let destParent: Atom | null = null;
  if (entry.fromParent === null) {
    const system = (await tx.byUrn("system"))!;
    await mayDo(tx, asker, "system.create", system);
  } else {
    const parent = await tx.get(entry.fromParent);
    if (parent === null || (await readable(tx, asker, parent)) === null) throw new AtomError("atom.not_found");
    if (await isDisallowedBulkParent(tx, parent)) throw new AtomError("bin.not_allowed");
    await mayDo(tx, asker, "atom.create", parent);
    destParent = parent;
  }

  // Exact original sibling name must still be free.
  if ((await tx.child(destParent?.id ?? null, entry.name)) !== null) {
    throw new AtomError("atom.name_taken");
  }
  if (await tx.binIdsTaken(entry.id)) {
    throw new AtomError("bin.id_taken");
  }

  const rows = await tx.binAtoms(entry.id);
  if (rows.length === 0) throw new AtomError("atom.not_found");
  rows.sort((a, b) => a.path.split(SEPARATOR).length - b.path.split(SEPARATOR).length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (rows[0]!.id !== entry.rootId) throw new AtomError("store.failed", "bin root mismatch");

  const pathById = new Map<Id, string>();
  const bulkAtoms: BulkAtomInsert[] = [];
  const typeEntries: BulkTypeEntry[] = [];
  const seenUrns = new Set<string>();

  for (const row of rows) {
    const isRoot = row.id === entry.rootId;
    const parentId = isRoot ? (destParent?.id ?? null) : row.parent_id;
    let newPath: string;
    if (parentId === null) {
      newPath = row.id;
    } else if (isRoot) {
      newPath = `${destParent!.path.join(SEPARATOR)}${SEPARATOR}${row.id}`;
    } else {
      const parentPath = pathById.get(parentId);
      if (parentPath === undefined) throw new AtomError("store.failed", "broken bin subtree parent");
      newPath = `${parentPath}${SEPARATOR}${row.id}`;
    }
    if (newPath.split(SEPARATOR).length > DEPTH_LIMIT) throw new AtomError("atom.too_deep");
    pathById.set(row.id, newPath);

    let doc: JsonObject;
    let config: JsonObject | null;
    try {
      doc = JSON.parse(row.doc) as JsonObject;
      config = row.config === null ? null : (JSON.parse(row.config) as JsonObject);
    } catch {
      throw new AtomError("store.failed", "corrupt bin atom json");
    }
    const { name, type, system, json: docText } = readDoc(doc);
    if (system || DISALLOWED_BIN_TYPES.has(type)) throw new AtomError("bin.not_allowed");
    const configText = readConfig(config);

    // Undo requires any URN in the subtree to still be free and non-reserved.
    if (row.urn !== null) {
      if (isReservedUrn(row.urn)) throw new AtomError("bin.not_allowed");
      if (seenUrns.has(row.urn) || (await tx.byUrn(row.urn)) !== null) throw new AtomError("atom.urn_taken");
      seenUrns.add(row.urn);
    }

    typeEntries.push({ id: row.id, parent_id: parentId, doc, config });
    bulkAtoms.push({
      id: row.id,
      parent_id: parentId,
      path: newPath,
      name,
      type,
      system: false,
      doc,
      docText,
      config,
      configText,
      urn: row.urn,
      revision: row.revision,
      created_at: row.created_at,
      updated_at: row.updated_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
      created_via: row.created_via,
      updated_via: row.updated_via,
    });
  }

  await validateBulkSubtree(tx, destParent, typeEntries);
  for (const a of bulkAtoms) {
    await addressAsLeft(tx, asker, gateway, a.type, a.doc);
    await triggerAsLeft(tx, asker, a.type, a.doc);
  }

  // Restore grant lists at every depth as they were, omitting grants whose user/group/role is gone.
  const savedGrants = await tx.binGrants(entry.id);
  const listedOrder: Id[] = [];
  const listedSet = new Set<Id>();
  const grantsByAtom = new Map<Id, BinGrantRow[]>();
  for (const g of savedGrants) {
    if (!pathById.has(g.atomId)) continue;
    if (!listedSet.has(g.atomId)) {
      listedSet.add(g.atomId);
      listedOrder.push(g.atomId);
    }
    if (g.kind === "user" || g.kind === "group") {
      let arr = grantsByAtom.get(g.atomId);
      if (arr === undefined) {
        arr = [];
        grantsByAtom.set(g.atomId, arr);
      }
      arr.push(g);
    }
  }

  const usersPlace = await tx.placeByUrn("users");
  const groupsPlace = await tx.placeByUrn("groups");
  const rolesPlace = await tx.placeByUrn("roles");
  const liveUser = new Map<Id, boolean>();
  const liveGroup = new Map<Id, boolean>();
  const liveRole = new Map<Id, boolean>();

  const checkLive = async (cache: Map<Id, boolean>, id: Id, expectedType: string, expectedParent: Id | null): Promise<boolean> => {
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    if (expectedParent === null) {
      cache.set(id, false);
      return false;
    }
    const found = await tx.get(id);
    const ok = found !== null && found.type === expectedType && found.parent_id === expectedParent;
    cache.set(id, ok);
    return ok;
  };

  const grantLists: BulkGrantListInsert[] = [];
  for (const atomId of listedOrder) {
    const surviving: BulkGrantInsert[] = [];
    const seenPrincipal = new Set<string>();
    for (const g of grantsByAtom.get(atomId) ?? []) {
      const roleOk = await checkLive(liveRole, g.roleId, "atom.role", rolesPlace?.id ?? null);
      if (!roleOk) continue;
      const principalOk =
        g.kind === "user"
          ? await checkLive(liveUser, g.principalId, USER, usersPlace?.id ?? null)
          : await checkLive(liveGroup, g.principalId, "atom.group", groupsPlace?.id ?? null);
      if (!principalOk) continue;
      const dedupKey = `${g.kind}:${g.principalId}`;
      if (seenPrincipal.has(dedupKey)) continue;
      seenPrincipal.add(dedupKey);
      surviving.push({ kind: g.kind as "user" | "group", principalId: g.principalId, roleId: g.roleId });
    }
    // ALWAYS keep the grant list atom itself even when `surviving` is empty (its presence restricts!).
    grantLists.push({ atomId, grants: surviving });
  }

  await tx.insertBulkSubtree({
    atoms: bulkAtoms,
    grants: grantLists,
    rootId: entry.rootId,
    by: askedBy(asker),
    deleteBinId: entry.id,
  });

  const restored = (await tx.get(entry.rootId))!;
  return { atom: await seenBy(tx, asker, restored), atoms: bulkAtoms.length };
}

/**
 * #297: Restore a Bin entry for its owner (or an active administrator for the administrators' Bin).
 * - Keeps original IDs (`409 bin.id_taken` if any ID is already in use).
 * - Tries `from_parent`; if gone or no longer writable, falls back to restorer's My Atoms (`moved_to_my_atoms: true`).
 * - Picks next free sibling name (`"Name 2"`, `"Name 3"`, ...) if taken.
 * - Drops any taken or reserved URN.
 * - Replaces every grant list in the subtree (root included) with a new strict list holding only
 *   (destination directory owner + administrators; outside every directory, administrators alone),
 *   and returns `former_shares` (at most 1,000).
 */
export async function restoreBinEntry(
  tx: KernelWriter,
  asker: Asker,
  gateway: Gateway,
  binId: Id,
  scope: "me" | "admin",
  nowMs: number,
): Promise<RestoreResult> {
  if (scope === "admin" && !(await isActiveAdministrator(tx, asker))) {
    throw new AtomError("permission.denied", "system.admin");
  }
  const entry = await tx.getBinEntry(binId, nowMs);
  if (entry === null) throw new AtomError("atom.not_found");
  if (scope === "me" && entry.ownerId !== asker.user) throw new AtomError("atom.not_found");
  if (scope === "admin" && entry.ownerId !== null) throw new AtomError("atom.not_found");

  if (await tx.binIdsTaken(entry.id)) {
    throw new AtomError("bin.id_taken");
  }

  // Choose destination: original `from_parent` if still live, readable, allowed, and writable; else restorer's My Atoms.
  let destParent: Atom | null = null;
  let movedToMyAtoms = false;
  let originalUsable = false;

  if (entry.fromParent === null) {
    const system = (await tx.byUrn("system"))!;
    if (await may(tx, asker, "system.create", system.id)) {
      destParent = null;
      originalUsable = true;
    }
  } else {
    const candidate = await tx.get(entry.fromParent);
    if (
      candidate !== null &&
      (await readable(tx, asker, candidate)) !== null &&
      !(await isDisallowedBulkParent(tx, candidate)) &&
      (await may(tx, asker, "atom.create", candidate.id))
    ) {
      destParent = candidate;
      originalUsable = true;
    }
  }

  if (!originalUsable) {
    const ownDir = await directoryOf(tx, asker.user);
    if (ownDir === null || !(await may(tx, asker, "atom.create", ownDir.id))) {
      throw new AtomError("permission.denied", "atom.create");
    }
    destParent = ownDir;
    movedToMyAtoms = true;
  }

  // Pick free sibling name at destination.
  let finalRootName = entry.name;
  let renamed = false;
  if ((await tx.child(destParent?.id ?? null, finalRootName)) !== null) {
    renamed = true;
    let n = 2;
    for (;;) {
      const candidate = numberedSiblingName(entry.name, n);
      if ((await tx.child(destParent?.id ?? null, candidate)) === null) {
        finalRootName = candidate;
        break;
      }
      n++;
    }
  }

  const rows = await tx.binAtoms(entry.id);
  if (rows.length === 0) throw new AtomError("atom.not_found");
  rows.sort((a, b) => a.path.split(SEPARATOR).length - b.path.split(SEPARATOR).length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (rows[0]!.id !== entry.rootId) throw new AtomError("store.failed", "bin root mismatch");

  const pathById = new Map<Id, string>();
  const bulkAtoms: BulkAtomInsert[] = [];
  const typeEntries: BulkTypeEntry[] = [];
  const usedUrns = new Set<string>();

  for (const row of rows) {
    const isRoot = row.id === entry.rootId;
    const parentId = isRoot ? (destParent?.id ?? null) : row.parent_id;
    let newPath: string;
    if (parentId === null) {
      newPath = row.id;
    } else if (isRoot) {
      newPath = `${destParent!.path.join(SEPARATOR)}${SEPARATOR}${row.id}`;
    } else {
      const parentPath = pathById.get(parentId);
      if (parentPath === undefined) throw new AtomError("store.failed", "broken bin subtree parent");
      newPath = `${parentPath}${SEPARATOR}${row.id}`;
    }
    if (newPath.split(SEPARATOR).length > DEPTH_LIMIT) throw new AtomError("atom.too_deep");
    pathById.set(row.id, newPath);

    let doc: JsonObject;
    let config: JsonObject | null;
    try {
      doc = JSON.parse(row.doc) as JsonObject;
      config = row.config === null ? null : (JSON.parse(row.config) as JsonObject);
    } catch {
      throw new AtomError("store.failed", "corrupt bin atom json");
    }
    if (isRoot && renamed) {
      doc = { ...doc, name: finalRootName };
    }
    const { name, type, system, json: docText } = readDoc(doc);
    if (system || DISALLOWED_BIN_TYPES.has(type)) throw new AtomError("bin.not_allowed");
    const configText = readConfig(config);

    // Drop any reserved or already-taken URN on Restore.
    let finalUrn = row.urn;
    if (finalUrn !== null) {
      if (isReservedUrn(finalUrn) || usedUrns.has(finalUrn) || (await tx.byUrn(finalUrn)) !== null) {
        finalUrn = null;
      } else {
        usedUrns.add(finalUrn);
      }
    }

    typeEntries.push({ id: row.id, parent_id: parentId, doc, config });
    bulkAtoms.push({
      id: row.id,
      parent_id: parentId,
      path: newPath,
      name,
      type,
      system: false,
      doc,
      docText,
      config,
      configText,
      urn: finalUrn,
      revision: row.revision,
      created_at: row.created_at,
      updated_at: row.updated_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
      created_via: row.created_via,
      updated_via: row.updated_via,
    });
  }

  await validateBulkSubtree(tx, destParent, typeEntries);
  for (const a of bulkAtoms) {
    await addressAsLeft(tx, asker, gateway, a.type, a.doc);
    await triggerAsLeft(tx, asker, a.type, a.doc);
  }

  // Build strict replacement grant lists (destination directory owner + administrators; outside every directory, administrators alone).
  const savedGrants = await tx.binGrants(entry.id);
  const listedOrder: Id[] = [];
  const listedSet = new Set<Id>();
  for (const g of savedGrants) {
    if (!pathById.has(g.atomId)) continue;
    if (!listedSet.has(g.atomId)) {
      listedSet.add(g.atomId);
      listedOrder.push(g.atomId);
    }
  }

  const destDirOwner = destParent !== null ? await directoryOwnerOf(tx, destParent.path) : null;
  const strictGrants = listedOrder.length > 0 ? await strictGrantListGrants(tx, destDirOwner) : [];
  const grantLists: BulkGrantListInsert[] = listedOrder.map(atomId => ({ atomId, grants: strictGrants }));

  // Collect former shares (at most 1,000), omitting administrators and the destination directory's owner who already have access.
  const formerShares: FormerShare[] = [];
  let formerSharesMore = false;
  const nameCache = new Map<Id, string | null>();
  const readableName = async (id: Id): Promise<string | null> => {
    const cached = nameCache.get(id);
    if (cached !== undefined) return cached;
    const found = await readable(tx, asker, await tx.get(id));
    const nm = found?.name ?? null;
    nameCache.set(id, nm);
    return nm;
  };

  for (const g of savedGrants) {
    if (!pathById.has(g.atomId)) continue;
    if (g.kind !== "user" && g.kind !== "group") continue;
    if (g.kind === "group" && (await isAdminGroup(tx, g.principalId))) continue;
    if (g.kind === "user" && destDirOwner !== null && g.principalId === destDirOwner) continue;
    if (formerShares.length >= FORMER_SHARES_MAX) {
      formerSharesMore = true;
      break;
    }
    const principalName = await readableName(g.principalId);
    const roleName = g.roleId !== "" ? await readableName(g.roleId) : null;
    formerShares.push({
      atom_id: g.atomId,
      kind: g.kind,
      principal_id: g.principalId,
      role_id: g.roleId,
      ...(principalName !== null ? { principal_name: principalName } : {}),
      ...(roleName !== null ? { role_name: roleName } : {}),
    });
  }

  await tx.insertBulkSubtree({
    atoms: bulkAtoms,
    grants: grantLists,
    rootId: entry.rootId,
    by: askedBy(asker),
    deleteBinId: entry.id,
  });

  const restored = (await tx.get(entry.rootId))!;
  return {
    atom: await seenBy(tx, asker, restored),
    atoms: bulkAtoms.length,
    moved_to_my_atoms: movedToMyAtoms,
    renamed,
    former_shares: formerShares,
    former_shares_more: formerSharesMore,
  };
}

/**
 * #297: startup expired-Bin sweep. Repeats size-bounded purge steps (<= 5,000 atoms / 32 MiB)
 * in separate transactions so other writers can interleave cleanly (zero idle timers, DI14).
 */
export async function purgeExpiredBinOnStart(kernel: Kernel, now: () => number, log?: Log): Promise<{ entries: number; atoms: number; bytes: number }> {
  let entries = 0;
  let atoms = 0;
  let bytes = 0;
  for (;;) {
    const res = await kernel.transaction(tx => tx.purgeExpiredBinStep(now(), { maxAtoms: BIN_PURGE_MAX_ATOMS, maxBytes: BIN_PURGE_MAX_BYTES }));
    entries += res.purgedEntries;
    atoms += res.purgedAtoms;
    bytes += res.purgedBytes;
    if (!res.more) break;
    // Yield between separate transactions so other writers are never starved.
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  if (entries > 0) log?.info(`purged ${entries} expired bin ${entries === 1 ? "entry" : "entries"} (${atoms} atoms)`);
  return { entries, atoms, bytes };
}

function pageOf(req: Request): PageRequest {
  const url = new URL(req.url);
  const page: PageRequest = {};
  const limit = url.searchParams.get("limit");
  if (limit !== null) {
    if (!/^\d+$/.test(limit)) throw new AtomError("page.invalid", "limit");
    page.limit = Number(limit);
  }
  const after = url.searchParams.get("after");
  if (after !== null) page.after = after;
  return page;
}

export interface BinRoutesAt {
  kernel: KernelWriter;
  askerOf: AskerOf;
  gateway: Gateway;
  guard?: Guard;
  now?: () => number;
}

/** #297: session-only Bin routes (`/api/v1/me/bin*`, `/api/v1/bin*`, `/api/v1/bin/:id/undo`). */
export function binRoutes({ kernel, askerOf, gateway, guard = () => {}, now = () => Date.now() }: BinRoutesAt): Routes {
  const sessionAsker = async (req: Request, mutate: boolean): Promise<Asker> => {
    const asker = await askerOf(req);
    // A34: all Bin routes are session-only — never available to personal tokens, app tokens, or agents.
    if (asker.how !== "session" || asker.scope !== undefined || asker.agent !== undefined) {
      throw new AtomError("session.unknown");
    }
    if (mutate) guard(req, asker);
    return asker;
  };

  const listFor = async (req: Request, scope: "me" | "admin"): Promise<Response> => {
    const asker = await sessionAsker(req, false);
    const pageReq = pageOf(req);
    const nowMs = now();
    return await kernel.reading(async tx => {
      const isAdmin = await isActiveAdministrator(tx, asker);
      if (scope === "admin" && !isAdmin) return failure("permission.denied", {}, { permission: "system.admin" });
      const ownerId = scope === "me" ? asker.user : null;
      const page = await tx.listBin(ownerId, nowMs, pageReq);
      const usage = await tx.binUsage(ownerId, nowMs);
      return answer({
        entries: page.entries.map(e => shownBinEntry(e, asker, isAdmin)),
        next: page.next,
        usage: {
          entries: usage.entries,
          bytes: usage.bytes,
          max_entries: BIN_OWNER_MAX_ENTRIES,
          max_bytes: BIN_OWNER_MAX_BYTES,
        },
      });
    });
  };

  const deleteOneFor = async (req: Request, id: Id, scope: "me" | "admin"): Promise<Response> => {
    const asker = await sessionAsker(req, true);
    const nowMs = now();
    return await changing(kernel, asker, async tx => {
      if (scope === "admin" && !(await isActiveAdministrator(tx, asker))) {
        throw new AtomError("permission.denied", "system.admin");
      }
      const ownerId = scope === "me" ? asker.user : null;
      const ok = await tx.deleteBinEntry(id, ownerId, nowMs);
      if (!ok) throw new AtomError("atom.not_found");
      return answer({ deleted: id });
    });
  };

  const emptyFor = async (req: Request, scope: "me" | "admin"): Promise<Response> => {
    const asker = await sessionAsker(req, true);
    let deletedEntries = 0;
    try {
      for (;;) {
        const nowMs = now();
        const step = await kernel.transaction(async tx => {
          if (scope === "admin" && !(await isActiveAdministrator(tx, asker))) {
            throw new AtomError("permission.denied", "system.admin");
          }
          const ownerId = scope === "me" ? asker.user : null;
          return await tx.emptyBinStep(ownerId, nowMs, { maxAtoms: BIN_PURGE_MAX_ATOMS, maxBytes: BIN_PURGE_MAX_BYTES });
        }, askedBy(asker));
        deletedEntries += step.removedEntries;
        if (!step.more) break;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      return answer({ deleted_entries: deletedEntries });
    } catch (error) {
      if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
        if (error.code === "permission.denied") return failure("permission.denied", {}, { permission: error.about! });
        return failure(error.code);
      }
      throw error;
    }
  };

  const restoreFor = async (req: Request, id: Id, scope: "me" | "admin"): Promise<Response> => {
    const asker = await sessionAsker(req, true);
    const nowMs = now();
    return await changing(kernel, asker, async tx => {
      const res = await restoreBinEntry(tx, asker, gateway, id, scope, nowMs);
      return answer(res);
    });
  };

  return {
    "/api/v1/me/bin": {
      GET: req => listFor(req, "me"),
      DELETE: req => emptyFor(req, "me"),
    },
    "/api/v1/me/bin/:id": {
      DELETE: (req, { id }) => deleteOneFor(req, id!, "me"),
    },
    "/api/v1/me/bin/:id/restore": {
      POST: (req, { id }) => restoreFor(req, id!, "me"),
    },
    "/api/v1/bin": {
      GET: req => listFor(req, "admin"),
      DELETE: req => emptyFor(req, "admin"),
    },
    "/api/v1/bin/:id": {
      DELETE: (req, { id }) => deleteOneFor(req, id!, "admin"),
    },
    "/api/v1/bin/:id/restore": {
      POST: (req, { id }) => restoreFor(req, id!, "admin"),
    },
    "/api/v1/bin/:id/undo": {
      POST: async (req, { id }) => {
        const asker = await sessionAsker(req, true);
        const nowMs = now();
        return await changing(kernel, asker, async tx => {
          const res = await undoBinEntry(tx, asker, gateway, id!, nowMs);
          return answer(res);
        });
      },
    },
  };
}

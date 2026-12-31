// #297: Copy domain logic (`POST /api/v1/atoms/:id/copy` and MCP `atom_copy`).
// One transaction, <= 1,000 atoms and <= 16 MiB, one at a time per person (`429 copy.busy`),
// checks `atom.get` on every atom in the subtree, gives new IDs, drops URNs, rewrites internal
// `ref: true` references, validates types, applies strict grant lists (root included), and refuses
// with `403 permission.denied` before writing if the copier would not be able to read the copy.

import { AtomError, DEPTH_LIMIT, PAGE_LIMIT, type Atom, type Id, type JsonObject } from "../../contract/model";
import { COPY_MAX_ATOMS, COPY_MAX_BYTES, type BulkAtomInsert, type BulkGrantListInsert } from "../kernel/format14";
import type { KernelWriter } from "../kernel/kernel";
import { newId, readConfig, readDoc, SEPARATOR } from "../kernel/rules";
import { isActiveAdministrator } from "./activity/access";
import { type HeldCallNotice, HELD_SUBTREE_COUNT_CAP, keepHeldCall, parseHeldMeta } from "./agents/held";
import { matchesHold } from "./agents/holds";
import { recordAgentWrite, type TrailContext } from "./agents/trail";
import { askedBy, type Asker } from "./asker";
import { out } from "./atoms";
import { bulkInsertsToAtoms, copySubtreeEdges } from "./links/sync";
import { hasDisallowedBulkType, isDisallowedBulkParent, isEligibleForBinOrCopy, isReservedUrn, numberedSiblingName } from "./bin";
import { mayDo, need, type HoldContext } from "./changes";
import { addressAsLeft, type Gateway } from "./gateway/written";
import { isBlockedTargetOnly, isForbiddenMcpType, isInBlockedSubtree, refuseCreate } from "./mcp/bans";
import { iso } from "./store/folders";
import { directoryOwnerOf, strictGrantListGrants } from "./store/users";
import { triggerAsLeft } from "./triggers/written";
import { validateBulkSubtree, type BulkTypeEntry } from "./types/check";
import { remembering } from "./types/read";

/** #297: per-server in-flight copy guard enforcing 1 concurrent copy per person (`429 copy.busy`). */
export type CopyGuard = Set<Id>;

export function openCopyGuard(): CopyGuard {
  return new Set<Id>();
}

/** #297: runs `work` under the per-person copy lock, throwing `429 copy.busy` (`wait: 1`) if already running. */
export async function withCopyGuard<T>(guard: CopyGuard, userId: Id, work: () => Promise<T>): Promise<T> {
  if (guard.has(userId)) throw new AtomError("copy.busy", "1");
  guard.add(userId);
  try {
    return await work();
  } finally {
    guard.delete(userId);
  }
}

export interface CopyOptions {
  /** MC8: true when called over MCP so personal tokens get the exact same MC8 descendant bans as agents. */
  mcp?: boolean;
}

/**
 * #297: shared domain helper for REST `POST /api/v1/atoms/:id/copy`, MCP `atom_copy`, and held-call replay.
 */
export async function copyAtom(
  tx: KernelWriter,
  asker: Asker,
  gateway: Gateway,
  id: Id,
  body: JsonObject,
  held?: HoldContext,
  trail?: TrailContext,
  options?: CopyOptions,
): Promise<Atom | HeldCallNotice> {
  if (body.parent_id === undefined) throw new AtomError("input.invalid", "parent_id");
  const parent_id = body.parent_id;
  if (parent_id !== null && typeof parent_id !== "string") throw new AtomError("input.invalid", "parent_id");
  let requestedName: string | undefined;
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || body.name === "") throw new AtomError("atom.name_required");
    requestedName = body.name;
  }

  // W3, W14: source and destination must both be readable before any other refusal.
  const source = await need(tx, asker, await tx.get(id));
  const to = parent_id === null ? null : await need(tx, asker, await tx.get(parent_id));

  const enforceMcpBans = asker.agent !== undefined || options?.mcp === true;

  // AG3, MC8: enforce agent/MCP bans on both source and destination.
  if (enforceMcpBans) {
    await refuseCreate(tx, to, { ...source.doc, name: requestedName ?? source.name });
    if (
      (await isInBlockedSubtree(tx, source)) ||
      (await isBlockedTargetOnly(tx, source)) ||
      (await isForbiddenMcpType(tx, source.type))
    ) {
      throw new AtomError("permission.denied", "atom.create");
    }
  }

  // Disallow copying into or out of seed/control-plane/secret/reserved-URN subtrees (Draft 5 allowlist).
  if (await isDisallowedBulkParent(tx, to)) {
    throw new AtomError("atom.kept", "disallowed copy destination");
  }
  if (!(await isEligibleForBinOrCopy(tx, source))) {
    throw new AtomError("atom.kept", "cannot copy this atom");
  }
  const hidden = await out(tx);

  // Destination permission check.
  if (asker.scope?.exact === true) {
    throw new AtomError("permission.denied", to === null ? "system.create" : "atom.create");
  }
  if (to === null) {
    await mayDo(tx, asker, "system.create", (await tx.byUrn("system"))!);
  } else {
    await mayDo(tx, asker, "atom.create", to);
  }

  // Walk entire source subtree within Copy bounds (<= 1,000 atoms and <= 16 MiB) and verify `atom.get` on EVERY atom.
  const sourceAtoms: Atom[] = [];
  const sourceTypes: string[] = [];
  let totalBytes = 0;
  let after: string | undefined;
  do {
    const page = await tx.subtree(source.id, { limit: PAGE_LIMIT, after });
    for (const desc of page.atoms) {
      if (sourceAtoms.length >= COPY_MAX_ATOMS) throw new AtomError("copy.too_large");
      const docBytes = Buffer.byteLength(JSON.stringify(desc.doc), "utf8");
      const cfgBytes = desc.config === null ? 0 : Buffer.byteLength(JSON.stringify(desc.config), "utf8");
      totalBytes += docBytes + cfgBytes;
      if (totalBytes > COPY_MAX_BYTES) throw new AtomError("copy.too_large");

      if (await hidden.ofReach(desc)) throw new AtomError("permission.denied", "atom.get");
      await mayDo(tx, asker, "atom.get", desc);

      if (desc.system || (desc.urn !== null && isReservedUrn(desc.urn))) {
        throw new AtomError("atom.kept", "cannot copy protected descendant");
      }
      sourceTypes.push(desc.type);
      if (
        enforceMcpBans &&
        ((await isInBlockedSubtree(tx, desc)) ||
          (await isBlockedTargetOnly(tx, desc)) ||
          (await isForbiddenMcpType(tx, desc.type)))
      ) {
        throw new AtomError("permission.denied", "atom.create");
      }
      sourceAtoms.push(desc);
    }
    after = page.next ?? undefined;
  } while (after !== undefined);

  if (await hasDisallowedBulkType(tx, sourceTypes)) {
    throw new AtomError("atom.kept", "cannot copy protected descendant");
  }

  if (sourceAtoms.length === 0) throw new AtomError("atom.not_found");
  sourceAtoms.sort((a, b) => a.path.length - b.path.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (sourceAtoms[0]!.id !== source.id) throw new AtomError("store.failed", "copy root mismatch");

  // Determine which source atoms have a grant list of their own (root included).
  const listedIds = new Set<Id>(await tx.listedBelow(source.id, COPY_MAX_ATOMS + 1));

  // Copier-readability pre-check BEFORE writing anything (#297):
  // 1) Root-level copy (`to === null`) without a grant list on the root would have no governing list -> unreadable!
  if (to === null && !listedIds.has(source.id)) {
    throw new AtomError("permission.denied", "atom.get");
  }
  // 2) Every copied atom that had a grant list gets a strict list with ONLY (destination dir owner + administrators;
  //    outside every directory, copier + administrators). If copier would then not be able to read the copy, refuse whole!
  const destDirOwner = to !== null ? await directoryOwnerOf(tx, to.path) : null;
  if (listedIds.size > 0 && destDirOwner !== null && destDirOwner !== asker.user) {
    const copierIsAdmin = await isActiveAdministrator(tx, asker);
    const scopeAllowsGet = asker.scope === undefined || asker.scope.permissions.includes("atom.get");
    if (!copierIsAdmin || !scopeAllowsGet) {
      throw new AtomError("permission.denied", "atom.get");
    }
  }

  // Root sibling name resolution at destination (Draft 5):
  // - With explicit `name`: refuse `409 atom.name_taken` if a sibling already has it.
  // - Without `name`: take the next free sibling name (`"Name 2"`, `"Name 3"`, ...).
  let targetName = requestedName ?? source.name;
  if ((await tx.child(to?.id ?? null, targetName)) !== null) {
    if (requestedName !== undefined) {
      throw new AtomError("atom.name_taken");
    }
    let n = 2;
    for (;;) {
      const candidate = numberedSiblingName(source.name, n);
      if ((await tx.child(to?.id ?? null, candidate)) === null) {
        targetName = candidate;
        break;
      }
      n++;
    }
  }

  // Allocate fresh IDs and compute new paths, validating depth and docs/types/refs BEFORE writing or holding.
  const idMap = new Map<Id, Id>();
  for (const desc of sourceAtoms) idMap.set(desc.id, newId());

  const newPathById = new Map<Id, string>();
  const typeEntries: BulkTypeEntry[] = [];
  const prepared: Array<{ oldId: Id; newId: Id; parentId: Id | null; path: string; doc: JsonObject; config: JsonObject | null; configText: string | null }> = [];

  for (const desc of sourceAtoms) {
    const isRoot = desc.id === source.id;
    const mappedId = idMap.get(desc.id)!;
    const mappedParentId = isRoot ? (to?.id ?? null) : idMap.get(desc.parent_id!)!;
    let newPath: string;
    if (mappedParentId === null) {
      newPath = mappedId;
    } else if (isRoot) {
      newPath = `${to!.path.join(SEPARATOR)}${SEPARATOR}${mappedId}`;
    } else {
      const parentPath = newPathById.get(mappedParentId);
      if (parentPath === undefined) throw new AtomError("store.failed", "broken copy parent path");
      newPath = `${parentPath}${SEPARATOR}${mappedId}`;
    }
    if (newPath.split(SEPARATOR).length > DEPTH_LIMIT) throw new AtomError("atom.too_deep");
    newPathById.set(mappedId, newPath);

    const doc: JsonObject = isRoot && targetName !== desc.name ? { ...desc.doc, name: targetName } : desc.doc;
    readDoc(doc);
    const configText = readConfig(desc.config);
    typeEntries.push({ id: mappedId, parent_id: mappedParentId, doc, config: desc.config });
    prepared.push({ oldId: desc.id, newId: mappedId, parentId: mappedParentId, path: newPath, doc, config: desc.config, configText });
  }

  // Validate types and rewrite internal `ref: true` references to the new IDs.
  const rewrittenDocs = await validateBulkSubtree(tx, to, typeEntries, idMap);
  await remembering(tx, async () => {
    for (let i = 0; i < prepared.length; i++) {
      const finalDoc = rewrittenDocs[i]!;
      const { type } = readDoc(finalDoc);
      await addressAsLeft(tx, asker, gateway, type, finalDoc);
      await triggerAsLeft(tx, asker, type, finalDoc);
    }
  });

  // AG7, AG8, AG9: agent create holds apply to copies too (held under action: "create" with source snapshot).
  if (asker.agent !== undefined && asker.agent.allowed_by === undefined && to !== null) {
    if ((await matchesHold(tx, asker, { action: "create", parent: to })) !== null) {
      const ctx = held ?? { door: "api", meta: parseHeldMeta(body, undefined, Date.now()), now: Date.now() };
      const summary = await tx.subtreeSummary(source.id, HELD_SUBTREE_COUNT_CAP);
      if (summary === null) throw new AtomError("atom.not_found");
      const args: JsonObject = {
        copy_from: source.id,
        parent_id: to.id,
        ...(requestedName !== undefined ? { name: requestedName } : {}),
      };
      return await keepHeldCall(
        tx,
        asker,
        {
          door: ctx.door,
          action: "create",
          args,
          snapshot: {
            parent_id: to.id,
            parent_revision: to.revision,
            parent_path: to.path.join("/"),
            source_id: source.id,
            source_revision: source.revision,
            source_path: source.path.join("/"),
            source_count: summary.count,
            source_more: summary.more,
            source_newest_change: summary.newestChange,
          },
          meta: ctx.meta,
        },
        ctx.now,
      );
    }
  }

  const nowMs = trail?.now ?? held?.now ?? Date.now();
  const nowIso = iso(nowMs);
  const createdBy = asker.user;
  const createdVia = asker.agent?.id ?? null;

  const bulkAtoms: BulkAtomInsert[] = prepared.map((item, i) => {
    const finalDoc = rewrittenDocs[i]!;
    const { name, type, json: docText } = readDoc(finalDoc);
    return {
      id: item.newId,
      parent_id: item.parentId,
      path: item.path,
      name,
      type,
      system: false,
      doc: finalDoc,
      docText,
      config: item.config,
      configText: item.configText,
      urn: null, // Copy always drops URNs.
      revision: 1,
      created_at: nowIso,
      updated_at: nowIso,
      created_by: createdBy,
      updated_by: createdBy,
      created_via: createdVia,
      updated_via: createdVia,
      // GR2: a copy's `text_by`/`text_via` are the copier when the atom has string text (`""` for system).
      text_by: typeof finalDoc.text === "string" ? (createdBy ?? "") : null,
      text_via: typeof finalDoc.text === "string" ? createdVia : null,
    };
  });

  // Strict grant lists for every copied atom that had one (root included).
  const grantLists: BulkGrantListInsert[] = [];
  if (listedIds.size > 0) {
    const strictOwner = destDirOwner ?? asker.user;
    const strictGrants = await strictGrantListGrants(tx, strictOwner);
    for (const item of prepared) {
      if (listedIds.has(item.oldId)) {
        grantLists.push({ atomId: item.newId, grants: strictGrants });
      }
    }
  }

  const newRootId = idMap.get(source.id)!;
  await tx.insertBulkSubtree({
    atoms: bulkAtoms,
    grants: grantLists,
    rootId: newRootId,
    by: askedBy(asker),
  });
  await copySubtreeEdges(
    tx,
    asker,
    sourceAtoms.map(a => a.id),
    idMap,
    bulkInsertsToAtoms(bulkAtoms),
  );

  const created = (await tx.get(newRootId))!;
  await recordAgentWrite(
    tx,
    asker,
    {
      kind: "created",
      atomId: created.id,
      revision: created.revision,
      name: created.name,
      type: created.type,
      parentId: created.parent_id,
      atoms: bulkAtoms.length,
      atomPath: created.path,
      parentPath: to?.path ?? null,
    },
    trail,
  );
  return created;
}

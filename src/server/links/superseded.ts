// GR10, SM16: single bounded batch helper computing strictly visible, non-mutual `superseded` state
// and `superseded_by` target for one page of atoms across `/search`, `/query`, `/tags/notes`, and MCP.
//
// Zero-oracle guarantee: a hidden newer note changes NOTHING in presence, flag, ordering, certainty,
// or `more` flags of any answer. Fast-path batching distributes candidates round-robin; any target
// hitting its fast-path cap continues paging via `backlinkFromIdsPage` up to a Laplace-drawn
// closed budget (`drawLinkBudget`), and mutual 2-cycles (`A <-> B`) are checked strictly over
// `(targets x visibleSuperseders)` with no arbitrary `LIMIT`.

import type { Id } from "../../../contract/model";
import type { KernelReader, PlaceMeta } from "../../kernel/kernel";
import { SEPARATOR } from "../../kernel/rules";
import { drawLinkBudget } from "../../kernel/search-rank";
import { within, type Asker } from "../asker";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { searchAlso } from "../search/predicate";
import { compareNewestThenId, LINK_KEYSET_PAGE, linkBounds } from "./visible";

export interface SupersededByRef {
  readonly id: Id;
  readonly name: string;
}

export interface SupersededPageResult {
  /** Maps each superseded atom ID to its newest visible non-mutual superseder. */
  readonly byTarget: Map<Id, SupersededByRef>;
  /** Maps each superseded atom ID to the full set of its visible non-mutual superseders. */
  readonly visibleSupersedersByTarget: Map<Id, Set<Id>>;
}

export interface ReadSupersededOptions {
  readonly excludeSignIn: boolean;
  readonly own?: Id;
  readonly placeIds?: ReadonlySet<Id>;
  readonly exact?: boolean;
}

const FAST_PER_TARGET = 64;
const FAST_TOTAL = 2_000;
const VISIBLE_PER_TARGET_MAX = 100;

/**
 * GR10/SM16: computes visible non-mutual `superseded` state for one page of `targetIds` inside the
 * caller's active `kernel.reading` snapshot.
 */
export async function readSupersededForPage(
  tx: KernelReader,
  asker: Asker,
  targetIds: readonly Id[],
  opts: ReadSupersededOptions,
): Promise<SupersededPageResult> {
  const byTarget = new Map<Id, SupersededByRef>();
  const visibleSupersedersByTarget = new Map<Id, Set<Id>>();
  if (targetIds.length === 0) return { byTarget, visibleSupersedersByTarget };

  const uniqueTargets = [...new Set(targetIds)];
  const batch = await tx.supersedesIncomingBatch(uniqueTargets, FAST_PER_TARGET, FAST_TOTAL);
  if (batch.byTarget.size === 0 && batch.truncatedTargets.size === 0) {
    return { byTarget, visibleSupersedersByTarget };
  }

  const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn: opts.excludeSignIn });
  const signInId = opts.excludeSignIn ? ((await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null) : null;
  const scopeCache = new Map<Id, boolean>();
  const ancestorCache = new Map<Id, boolean>();
  const metaCache = new Map<Id, PlaceMeta | null>();
  const visCache = new Map<Id, boolean>();

  const canSeeAncestor = async (id: Id): Promise<boolean> => {
    const cached = ancestorCache.get(id);
    if (cached !== undefined) return cached;
    const p = await tx.place(id);
    let ok = false;
    if (p !== null && (signInId === null || !p.path.split(SEPARATOR).includes(signInId))) {
      ok = (await tx.can(asker.user, "atom.get", p.id)) && (await also(p));
      if (ok && asker.scope !== undefined) {
        ok = await within(
          tx,
          asker.scope,
          "atom.get",
          { id: p.id, parent_id: p.parent_id, system: p.system === 1 },
          scopeCache,
        );
      }
    }
    ancestorCache.set(id, ok);
    return ok;
  };

  const checkCandidates = async (ids: readonly Id[]): Promise<Map<Id, PlaceMeta>> => {
    const out = new Map<Id, PlaceMeta>();
    const need = [...new Set(ids)].filter(id => !visCache.has(id));
    if (need.length > 0) {
      const metas = await tx.atomPlacesMeta(need);
      const perms = await tx.canMany(asker.user, ["atom.get"], need);
      for (const id of need) {
        const meta = metas.get(id) ?? null;
        metaCache.set(id, meta);
        let ok = false;
        if (meta !== null && perms.get(id)?.has("atom.get")) {
          const pathIds = meta.path.split(SEPARATOR);
          if (signInId === null || !pathIds.includes(signInId)) {
            if (
              await also({
                id: meta.id,
                parent_id: meta.parent_id,
                path: meta.path,
                name: meta.name,
                type: meta.type,
                system: meta.system,
              })
            ) {
              let start = 0;
              let scopePlaceOk = true;
              if (opts.placeIds !== undefined) {
                if (opts.exact === true) {
                  if (!opts.placeIds.has(meta.id)) scopePlaceOk = false;
                  else start = pathIds.length - 1;
                } else {
                  const idx = pathIds.findIndex(pid => opts.placeIds!.has(pid));
                  if (idx === -1) scopePlaceOk = false;
                  else start = idx;
                }
              } else if (opts.own !== undefined) {
                const ownIdx = pathIds.indexOf(opts.own);
                if (ownIdx >= 0) start = ownIdx;
              }
              if (scopePlaceOk && asker.scope !== undefined) {
                scopePlaceOk = await within(
                  tx,
                  asker.scope,
                  "atom.get",
                  { id: meta.id, parent_id: meta.parent_id, system: meta.system === 1 },
                  scopeCache,
                );
              }
              if (scopePlaceOk) {
                let ancestorsOk = true;
                for (let i = start; i < pathIds.length - 1; i++) {
                  if (!(await canSeeAncestor(pathIds[i]!))) {
                    ancestorsOk = false;
                    break;
                  }
                }
                ok = ancestorsOk;
              }
            }
          }
        }
        visCache.set(id, ok);
      }
    }
    for (const id of ids) {
      if (visCache.get(id) === true) {
        const meta = metaCache.get(id);
        if (meta !== null && meta !== undefined) out.set(id, meta);
      }
    }
    return out;
  };

  // Batch-check fast-path candidates in one call.
  const allFast = new Set<Id>();
  for (const [targetId, fromIds] of batch.byTarget) {
    for (const fromId of fromIds) {
      if (fromId !== targetId) allFast.add(fromId);
    }
  }
  const fastVisible = allFast.size > 0 ? await checkCandidates([...allFast]) : new Map<Id, PlaceMeta>();

  const visMetasByTarget = new Map<Id, Map<Id, PlaceMeta>>();
  for (const [targetId, fromIds] of batch.byTarget) {
    const map = new Map<Id, PlaceMeta>();
    for (const fromId of fromIds) {
      if (fromId === targetId) continue;
      const meta = fastVisible.get(fromId);
      if (meta !== undefined && map.size < VISIBLE_PER_TARGET_MAX) map.set(fromId, meta);
    }
    if (map.size > 0) visMetasByTarget.set(targetId, map);
  }

  // Continuation paging for any target whose fast-path slice hit `capPerTarget` or `capTotal`
  // so hidden incoming `supersedes` edges cannot starve a visible superseder.
  for (const targetId of batch.truncatedTargets) {
    const curVis = visMetasByTarget.get(targetId) ?? new Map<Id, PlaceMeta>();
    const fastList = batch.byTarget.get(targetId) ?? [];
    let afterFromId = fastList.length > 0 ? fastList[fastList.length - 1]! : "";
    const closedSeen = new Set<Id>();
    for (const fid of fastList) {
      if (fid !== targetId && visCache.get(fid) === false) closedSeen.add(fid);
    }
    const closedBudget = drawLinkBudget(
      linkBounds.closedCap,
      linkBounds.closedFixed,
      asker.user,
      "superseded",
      targetId,
    );
    while (curVis.size < VISIBLE_PER_TARGET_MAX && closedSeen.size < closedBudget) {
      const page = await tx.backlinkFromIdsPage(targetId, "supersedes", afterFromId, LINK_KEYSET_PAGE);
      if (page.length === 0) break;
      afterFromId = page[page.length - 1]!;
      const nonSelf = page.filter(id => id !== targetId);
      const vis = nonSelf.length > 0 ? await checkCandidates(nonSelf) : new Map<Id, PlaceMeta>();
      for (const id of nonSelf) {
        const meta = vis.get(id);
        if (meta !== undefined) {
          if (curVis.size < VISIBLE_PER_TARGET_MAX) curVis.set(id, meta);
        } else {
          closedSeen.add(id);
        }
      }
      if (page.length < LINK_KEYSET_PAGE) break;
    }
    if (curVis.size > 0) visMetasByTarget.set(targetId, curVis);
  }

  if (visMetasByTarget.size === 0) return { byTarget, visibleSupersedersByTarget };

  // Exact mutual 2-cycle check strictly over `(targets with visible superseders x their visible superseders)`.
  const allSupIds = new Set<Id>();
  for (const map of visMetasByTarget.values()) {
    for (const id of map.keys()) allSupIds.add(id);
  }
  const reversePairs = await tx.supersedesOutgoingPairs([...visMetasByTarget.keys()], [...allSupIds]);

  for (const [targetId, map] of visMetasByTarget) {
    const visList: PlaceMeta[] = [];
    for (const [supId, meta] of map) {
      if (reversePairs.has(`${targetId}\0${supId}`)) continue;
      visList.push(meta);
    }
    if (visList.length === 0) continue;
    visList.sort(compareNewestThenId);
    const newest = visList[0]!;
    byTarget.set(targetId, { id: newest.id, name: newest.name });
    visibleSupersedersByTarget.set(targetId, new Set(visList.map(m => m.id)));
  }

  return { byTarget, visibleSupersedersByTarget };
}

/**
 * SM16: pure ordering + certainty-cap helper for `query`.
 * When a visible non-mutual superseder is also in `items`:
 * - caps the old note's `sure` from `"high"` to `"middling"`;
 * - propagates priority backwards so the newer note rises into the old note's slot;
 * - emits a deterministic topological ordering (`newer` before `old`), breaking ties by
 *   `(effectivePriority, originalIndex)` and breaking any 3+ cycle safely by lowest index.
 * Note: worst-case O(n^3) priority propagation is bounded by `query`'s `limit <= 10`.
 */
export function applySupersedesRanking<T extends { id: Id; sure: "high" | "middling" | "low" }>(
  items: readonly T[],
  visibleSupersedersByTarget: ReadonlyMap<Id, ReadonlySet<Id>>,
): T[] {
  const n = items.length;
  if (n === 0 || visibleSupersedersByTarget.size === 0) return items.map(item => ({ ...item }));

  const indexById = new Map<Id, number>();
  for (let i = 0; i < n; i++) indexById.set(items[i]!.id, i);

  const out: T[] = items.map(item => ({ ...item }));
  const adj: number[][] = Array.from({ length: n }, () => []);
  const inDegree = new Array<number>(n).fill(0);
  let hasConstraint = false;

  for (let oldIdx = 0; oldIdx < n; oldIdx++) {
    const supSet = visibleSupersedersByTarget.get(out[oldIdx]!.id);
    if (supSet === undefined || supSet.size === 0) continue;
    let presentSuperseder = false;
    for (const supId of supSet) {
      const newIdx = indexById.get(supId);
      if (newIdx === undefined || newIdx === oldIdx) continue;
      presentSuperseder = true;
      adj[newIdx]!.push(oldIdx);
      inDegree[oldIdx]!++;
      hasConstraint = true;
    }
    if (presentSuperseder && out[oldIdx]!.sure === "high") {
      out[oldIdx]!.sure = "middling";
    }
  }

  if (!hasConstraint) return out;

  // Propagate effective priority backwards from `old` to `newer` so `New` takes `Old`'s slot.
  const priority = out.map((_, i) => i);
  for (let iter = 0; iter < n; iter++) {
    let changed = false;
    for (let u = 0; u < n; u++) {
      for (const v of adj[u]!) {
        if (priority[v]! < priority[u]!) {
          priority[u] = priority[v]!;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Deterministic Kahn sort breaking ties by `(priority, originalIndex)` (and breaking 3+ cycles by lowest index).
  const emitted = new Array<boolean>(n).fill(false);
  const result: T[] = [];
  for (let step = 0; step < n; step++) {
    let pick = -1;
    for (let i = 0; i < n; i++) {
      if (emitted[i] || inDegree[i]! > 0) continue;
      if (pick === -1 || priority[i]! < priority[pick]! || (priority[i]! === priority[pick]! && i < pick)) {
        pick = i;
      }
    }
    if (pick === -1) {
      // 3+ cycle fallback: pick the remaining node with lowest `(priority, originalIndex)`.
      for (let i = 0; i < n; i++) {
        if (emitted[i]) continue;
        if (pick === -1 || priority[i]! < priority[pick]! || (priority[i]! === priority[pick]! && i < pick)) {
          pick = i;
        }
      }
    }
    emitted[pick] = true;
    result.push(out[pick]!);
    for (const v of adj[pick]!) {
      inDegree[v]!--;
    }
  }
  return result;
}

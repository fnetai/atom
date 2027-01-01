// GR10, SM16: single bounded batch helper computing strictly visible, non-mutual `superseded` state
// and `superseded_by` target for one page of atoms across `/search`, `/query`, `/tags/notes`, and MCP.
//
// Zero-oracle guarantee: a hidden newer note changes NOTHING in presence, flag, ordering, certainty,
// or `more` flags of any answer. Mutual 2-cycles (`A <-> B`) leave both bonds intact and mark/rank
// neither atom as old.

import type { Id } from "../../../contract/model";
import type { KernelReader, PlaceMeta } from "../../kernel/kernel";
import { SEPARATOR } from "../../kernel/rules";
import { within, type Asker } from "../asker";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { searchAlso } from "../search/predicate";
import { compareNewestThenId } from "./visible";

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

/**
 * GR10/SM16: computes visible non-mutual `superseded` state for one page of `targetIds` inside the
 * caller's active `kernel.reading` snapshot using one bounded `supersedesGraphFor` query.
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
  const graph = await tx.supersedesGraphFor(uniqueTargets);
  if (graph.incoming.size === 0) return { byTarget, visibleSupersedersByTarget };

  // Collect candidate non-self, non-mutual-cycle superseder IDs.
  const candByTarget = new Map<Id, Id[]>();
  const allCandIds = new Set<Id>();
  for (const [targetId, fromIds] of graph.incoming) {
    const outSet = graph.outgoing.get(targetId);
    const filtered: Id[] = [];
    for (const fromId of fromIds) {
      if (fromId === targetId) continue;
      if (outSet?.has(fromId)) continue;
      filtered.push(fromId);
      allCandIds.add(fromId);
    }
    if (filtered.length > 0) candByTarget.set(targetId, filtered);
  }
  if (allCandIds.size === 0) return { byTarget, visibleSupersedersByTarget };

  // Batch-filter candidate superseders using the caller's exact live visibility rules.
  const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn: opts.excludeSignIn });
  const signInId = opts.excludeSignIn ? ((await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null) : null;
  const candIdsList = [...allCandIds];
  const metas = await tx.atomPlacesMeta(candIdsList);
  const perms = await tx.canMany(asker.user, ["atom.get"], candIdsList);
  const scopeCache = new Map<Id, boolean>();
  const ancestorCache = new Map<Id, boolean>();

  const canSeeAncestor = async (id: Id): Promise<boolean> => {
    const cached = ancestorCache.get(id);
    if (cached !== undefined) return cached;
    const p = await tx.place(id);
    let ok = false;
    if (p !== null && (signInId === null || !p.path.split(SEPARATOR).includes(signInId))) {
      ok = (await tx.can(asker.user, "atom.get", p.id)) && (await also(p));
    }
    ancestorCache.set(id, ok);
    return ok;
  };

  const visibleMetas = new Map<Id, PlaceMeta>();
  for (const id of candIdsList) {
    const meta = metas.get(id);
    if (meta === undefined) continue;
    if (!(perms.get(id)?.has("atom.get"))) continue;
    const pathIds = meta.path.split(SEPARATOR);
    if (signInId !== null && pathIds.includes(signInId)) continue;
    if (!(await also({ id: meta.id, parent_id: meta.parent_id, path: meta.path, name: meta.name, type: meta.type, system: meta.system }))) {
      continue;
    }
    let start = 0;
    if (opts.placeIds !== undefined) {
      const idx = pathIds.findIndex(pid => opts.placeIds!.has(pid));
      if (idx === -1 || (opts.exact === true && meta.id !== pathIds[idx])) continue;
      start = idx;
    } else if (opts.own !== undefined) {
      const ownIdx = pathIds.indexOf(opts.own);
      if (ownIdx >= 0) start = ownIdx;
    }
    if (asker.scope !== undefined) {
      const okScope = await within(
        tx,
        asker.scope,
        "atom.get",
        { id: meta.id, parent_id: meta.parent_id, system: meta.system === 1 },
        scopeCache,
      );
      if (!okScope) continue;
    }
    let ancestorsOk = true;
    for (let i = start; i < pathIds.length - 1; i++) {
      if (!(await canSeeAncestor(pathIds[i]!))) {
        ancestorsOk = false;
        break;
      }
    }
    if (!ancestorsOk) continue;
    visibleMetas.set(id, meta);
  }

  for (const [targetId, candIds] of candByTarget) {
    const visList: PlaceMeta[] = [];
    for (const cid of candIds) {
      const meta = visibleMetas.get(cid);
      if (meta !== undefined) visList.push(meta);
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

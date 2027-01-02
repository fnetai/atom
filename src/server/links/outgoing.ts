// GR4 (d5): outgoing edges reader for `GET /api/v1/atoms/:id/links`.

import type { Id } from "../../../contract/model";
import { EDGE_CAP_PER_KIND, type EdgeKind } from "../../kernel/edges";
import type { KernelReader, PlaceMeta } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { isLinkSweepCatchingUp } from "./sweep";
import {
  ALL_KINDS,
  compareCodePoints,
  KIND_RANK,
  LINK_KEYSET_PAGE,
  openVisibilityContext,
} from "./visible";

export interface OutgoingLinkItem {
  key: string;
  id: Id;
  name: string;
  path: Id[];
  names: string[];
  kind: EdgeKind;
}

export interface OutgoingLinksOutcome {
  links: OutgoingLinkItem[];
  more: boolean;
  catching_up?: true;
}

/**
 * GR4: reads outgoing edges of `targetId`, returning `{ links: [{ key, id, name, path, names, kind }], more, catching_up? }`.
 * Unresolved links are absent from `atom_edge` and closed targets are filtered out identically.
 */
export async function readOutgoingLinks(
  tx: KernelReader,
  asker: Asker,
  targetId: Id,
  opts: { excludeSignIn: boolean; limit?: number; kind?: EdgeKind },
): Promise<OutgoingLinksOutcome> {
  const ctx = await openVisibilityContext(tx, asker, targetId, "links", opts.excludeSignIn);
  const catchingUp = await isLinkSweepCatchingUp(tx);
  const maxScan = EDGE_CAP_PER_KIND * (opts.kind !== undefined ? 1 : ALL_KINDS.length) + 1;
  const rows = await tx.edgesFromBounded(targetId, maxScan, opts.kind !== undefined ? [opts.kind] : undefined);
  let hitBound = rows.length >= maxScan;

  const targetIds: Id[] = [];
  const seenTargets = new Set<Id>();
  for (const r of rows) {
    if (!seenTargets.has(r.to_id)) {
      seenTargets.add(r.to_id);
      targetIds.push(r.to_id);
    }
  }

  // Batch-filter targets up to the shared drawn closed budget.
  const visibleMap = new Map<Id, PlaceMeta>();
  for (let i = 0; i < targetIds.length; i += LINK_KEYSET_PAGE) {
    if (ctx.closedSeen.size >= ctx.closedBudget) {
      hitBound = true;
      break;
    }
    const chunk = targetIds.slice(i, i + LINK_KEYSET_PAGE);
    const { visible: vis, closedHit } = await ctx.filterVisible(chunk);
    for (const [id, meta] of vis) visibleMap.set(id, meta);
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && i + LINK_KEYSET_PAGE < targetIds.length)) {
      hitBound = true;
      break;
    }
  }

  const collected: Omit<OutgoingLinkItem, "names">[] = [];
  for (const r of rows) {
    const meta = visibleMap.get(r.to_id);
    if (meta === undefined) continue;
    collected.push({
      key: r.anchor_key,
      id: meta.id,
      name: meta.name,
      path: ctx.clipPath(meta),
      kind: r.kind,
    });
  }
  collected.sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      compareCodePoints(a.key, b.key) ||
      compareCodePoints(a.id, b.id),
  );

  const cut = opts.limit !== undefined ? collected.slice(0, opts.limit) : collected;
  const knownNames = new Map<Id, string>(cut.map(item => [item.id, item.name]));
  if (cut.length > 0) {
    await ctx.namesForPath([...new Set(cut.flatMap(i => i.path))], knownNames);
  }
  const links: OutgoingLinkItem[] = [];
  for (const item of cut) {
    links.push({
      ...item,
      names: await ctx.namesForPath(item.path, knownNames),
    });
  }
  const more = (opts.limit !== undefined && collected.length > opts.limit) || hitBound;
  return {
    links,
    more,
    ...(catchingUp ? { catching_up: true as const } : {}),
  };
}

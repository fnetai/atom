// GR4 (d5): incoming backlinks reader for `GET /api/v1/atoms/:id/backlinks` and MCP `atom_backlinks`.

import type { Id } from "../../../contract/model";
import type { EdgeKind } from "../../kernel/edges";
import type { KernelReader, PlaceMeta } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { openIncomingStreams } from "./streams";
import { isLinkSweepCatchingUp } from "./sweep";
import {
  ALL_KINDS,
  BACKLINKS_LIMIT_DEFAULT,
  compareNewestThenId,
  LINK_KEYSET_PAGE,
  linkBounds,
  openVisibilityContext,
} from "./visible";

export interface BacklinkItem {
  id: Id;
  name: string;
  path: Id[];
  names: string[];
  kind: EdgeKind;
  updated_at: string;
}

export interface BacklinksOutcome {
  backlinks: BacklinkItem[];
  more: boolean;
  catching_up?: true;
}

/**
 * GR4, GR9, GR10: reads incoming edges of `targetId` via `openIncomingStreams`, deduplicating `from_id`
 * (`'link'` > `'quote'` > `'supersedes'` > `'ref'` > `'trigger'`), collecting up to `linkBounds.visibleMax` visible distinct
 * `from_id`s doc-free, sorting newest-first (`updated_at DESC, id ASC`), and slicing to `limit`.
 */
export async function readBacklinks(
  tx: KernelReader,
  asker: Asker,
  targetId: Id,
  opts: { excludeSignIn: boolean; limit?: number; kind?: EdgeKind },
): Promise<BacklinksOutcome> {
  const ctx = await openVisibilityContext(tx, asker, targetId, "backlinks", opts.excludeSignIn);
  const catchingUp = await isLinkSweepCatchingUp(tx);
  const limit = opts.limit ?? BACKLINKS_LIMIT_DEFAULT;
  const kinds = opts.kind !== undefined ? [opts.kind] : ALL_KINDS;
  const streams = await openIncomingStreams(tx, targetId, kinds);

  const visibleEntries: { meta: PlaceMeta; kind: EdgeKind }[] = [];
  let hitBound = false;

  while (visibleEntries.length < linkBounds.visibleMax && ctx.closedSeen.size < ctx.closedBudget) {
    const { items: batch, hasMore } = await streams.nextBatch(LINK_KEYSET_PAGE);
    if (batch.length === 0) break;

    const { visible: vis, closedHit } = await ctx.filterVisible(batch.map(b => b.id));
    for (const item of batch) {
      const meta = vis.get(item.id);
      if (meta === undefined) continue;
      if (visibleEntries.length < linkBounds.visibleMax) {
        visibleEntries.push({ meta, kind: item.kind });
      } else {
        hitBound = true;
      }
    }
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && hasMore)) {
      hitBound = true;
      break;
    }
    if (visibleEntries.length >= linkBounds.visibleMax && hasMore) {
      hitBound = true;
      break;
    }
  }

  if (!hitBound && streams.hasMore()) {
    hitBound = true;
  }

  visibleEntries.sort((a, b) => compareNewestThenId(a.meta, b.meta));
  const slice = visibleEntries.slice(0, limit);
  const knownNames = new Map<Id, string>(slice.map(e => [e.meta.id, e.meta.name]));
  const backlinks: BacklinkItem[] = [];
  for (const e of slice) {
    const path = ctx.clipPath(e.meta);
    const names = await ctx.namesForPath(path, knownNames);
    backlinks.push({
      id: e.meta.id,
      name: e.meta.name,
      path,
      names,
      kind: e.kind,
      updated_at: e.meta.updated_at,
    });
  }

  return {
    backlinks,
    more: visibleEntries.length > limit || hitBound,
    ...(catchingUp ? { catching_up: true as const } : {}),
  };
}

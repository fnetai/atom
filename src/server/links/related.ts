// GR5, GR6 (d5): bounded 1–2 hop BFS over visible `'link'` and `'ref'` edges only (omits `'trigger'`
// and sibling-only entries). Shows visible `atom.type` and `registry` entries as leaf neighbours
// without ever expanding through them.

import type { Id } from "../../../contract/model";
import { EDGE_CAP_PER_KIND, type EdgeKind } from "../../kernel/edges";
import type { KernelReader, PlaceMeta } from "../../kernel/kernel";
import { pickWinningTagDisplay, type TagSource } from "../../kernel/tags";
import { scopeAllowsPlace } from "../activity/access";
import type { Asker } from "../asker";
import { openIncomingStreams } from "./streams";
import { isLinkSweepCatchingUp } from "./sweep";
import {
  compareCodePoints,
  compareNewestThenId,
  LINK_KEYSET_PAGE,
  linkBounds,
  openVisibilityContext,
  RELATED_LIMIT_DEFAULT,
  type VisibilityContext,
} from "./visible";

export type RelatedWhy = "links to" | "linked from" | "references" | "referenced by" | "shares tag";

export interface RelatedItem {
  id: Id;
  name: string;
  path: Id[];
  names: string[];
  why: RelatedWhy;
  tag?: string;
  via?: { id: Id; name: string; why: RelatedWhy };
}

export interface RelatedOutcome {
  related: RelatedItem[];
  more: boolean;
  catching_up?: true;
}

const RELATED_KINDS: readonly EdgeKind[] = ["link", "ref"];
const WHY_RANK: Record<RelatedWhy, number> = {
  "links to": 0,
  "linked from": 1,
  references: 2,
  "referenced by": 3,
  "shares tag": 4,
};
const TAG_SOURCE_RANK: Record<TagSource, number> = {
  frontmatter: 0,
  agent: 1,
  suggested: 2,
};

interface Hop1Entry {
  meta: PlaceMeta;
  why: RelatedWhy;
}

interface Hop2Acc {
  meta: PlaceMeta;
  score: number;
  bestWeight: number;
  viaId: Id;
  viaName: string;
  viaWhy: RelatedWhy;
  why: RelatedWhy;
}

const outWhy = (kind: EdgeKind): RelatedWhy => (kind === "link" ? "links to" : "references");
const inWhy = (kind: EdgeKind): RelatedWhy => (kind === "link" ? "linked from" : "referenced by");

/** Step 1: collect target outgoing edges and page incoming edges live up to `visibleMax` / closed budget. */
async function readNearest(
  tx: KernelReader,
  ctx: VisibilityContext,
  targetId: Id,
): Promise<{ hop1Map: Map<Id, Hop1Entry>; hop1Sorted: Hop1Entry[]; hitBound: boolean }> {
  const hop1Map = new Map<Id, Hop1Entry>();
  let hitBound = false;

  const setHop1 = (id: Id, meta: PlaceMeta, why: RelatedWhy): boolean => {
    const existing = hop1Map.get(id);
    if (existing !== undefined) {
      if (WHY_RANK[why] < WHY_RANK[existing.why]) existing.why = why;
      return true;
    }
    if (hop1Map.size >= linkBounds.visibleMax) {
      hitBound = true;
      return false;
    }
    hop1Map.set(id, { meta, why });
    return true;
  };

  const outCap = EDGE_CAP_PER_KIND + 1;
  const outLink = await tx.edgesFromBounded(targetId, outCap, ["link"]);
  const outRef = await tx.edgesFromBounded(targetId, outCap, ["ref"]);
  if (outLink.length >= outCap || outRef.length >= outCap) hitBound = true;

  const hop1Out = new Map<Id, RelatedWhy>();
  const addOut = (id: Id, why: RelatedWhy) => {
    if (id === targetId) return;
    const cur = hop1Out.get(id);
    if (cur === undefined || WHY_RANK[why] < WHY_RANK[cur]) hop1Out.set(id, why);
  };
  for (const r of outLink) addOut(r.to_id, outWhy(r.kind));
  for (const r of outRef) addOut(r.to_id, outWhy(r.kind));

  const outIds = [...hop1Out.keys()];
  let stopped = false;
  for (let i = 0; i < outIds.length; i += LINK_KEYSET_PAGE) {
    if (ctx.closedSeen.size >= ctx.closedBudget) {
      hitBound = true;
      stopped = true;
      break;
    }
    const chunk = outIds.slice(i, i + LINK_KEYSET_PAGE);
    const { visible: vis, closedHit } = await ctx.filterVisible(chunk);
    for (const [id, meta] of vis) {
      if (!setHop1(id, meta, hop1Out.get(id)!)) {
        stopped = true;
        break;
      }
    }
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && i + LINK_KEYSET_PAGE < outIds.length)) {
      hitBound = true;
      stopped = true;
      break;
    }
    if (stopped) break;
  }

  const streams = await openIncomingStreams(tx, targetId, RELATED_KINDS, targetId);
  while (!stopped && hop1Map.size < linkBounds.visibleMax && ctx.closedSeen.size < ctx.closedBudget) {
    const { items: batch, hasMore } = await streams.nextBatch(LINK_KEYSET_PAGE);
    if (batch.length === 0) break;
    const { visible: vis, closedHit } = await ctx.filterVisible(batch.map(b => b.id));
    for (const item of batch) {
      const meta = vis.get(item.id);
      if (meta === undefined) continue;
      if (!setHop1(item.id, meta, inWhy(item.kind))) {
        stopped = true;
        break;
      }
    }
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && hasMore)) {
      hitBound = true;
      stopped = true;
      break;
    }
    if (hop1Map.size >= linkBounds.visibleMax && hasMore) {
      hitBound = true;
      stopped = true;
      break;
    }
  }
  if (!stopped && streams.hasMore()) hitBound = true;

  const hop1Sorted = [...hop1Map.values()].sort(
    (a, b) =>
      (WHY_RANK[a.why] < 2 ? 0 : 1) - (WHY_RANK[b.why] < 2 ? 0 : 1) ||
      compareNewestThenId(a.meta, b.meta),
  );
  return { hop1Map, hop1Sorted, hitBound };
}

/** Step 2 helper: reads one bridge's neighbours capped at `seedEdgesMax` visible and `bridgeRawMax` raw distinct IDs. */
async function readBridge(
  tx: KernelReader,
  ctx: VisibilityContext,
  bridgeId: Id,
): Promise<{ visible: Map<Id, { meta: PlaceMeta; why: RelatedWhy }>; hitBound: boolean }> {
  const visibleEdgeCap = linkBounds.seedEdgesMax;
  const bridgeRawCap = linkBounds.bridgeRawMax;
  const visible = new Map<Id, { meta: PlaceMeta; why: RelatedWhy }>();
  const seen = new Set<Id>();
  let rawChecked = 0;
  let truncated = false;
  let stopped = false;

  const recordVis = (id: Id, meta: PlaceMeta, why: RelatedWhy): boolean => {
    const cur = visible.get(id);
    if (cur !== undefined) {
      if (WHY_RANK[why] < WHY_RANK[cur.why]) cur.why = why;
      return true;
    }
    if (visible.size >= visibleEdgeCap) {
      truncated = true;
      return false;
    }
    visible.set(id, { meta, why });
    return true;
  };

  const outLink = await tx.edgesFromBounded(bridgeId, bridgeRawCap, ["link"]);
  const outRef = await tx.edgesFromBounded(bridgeId, bridgeRawCap, ["ref"]);
  if (outLink.length >= bridgeRawCap || outRef.length >= bridgeRawCap) truncated = true;
  const bOut = new Map<Id, RelatedWhy>();
  const addOut = (id: Id, why: RelatedWhy) => {
    if (id === bridgeId) return;
    const cur = bOut.get(id);
    if (cur === undefined || WHY_RANK[why] < WHY_RANK[cur]) bOut.set(id, why);
  };
  for (const r of outLink) addOut(r.to_id, outWhy(r.kind));
  for (const r of outRef) addOut(r.to_id, outWhy(r.kind));

  const outEntries = [...bOut.entries()];
  for (let i = 0; i < outEntries.length; i += LINK_KEYSET_PAGE) {
    if (rawChecked >= bridgeRawCap || visible.size >= visibleEdgeCap || ctx.closedSeen.size >= ctx.closedBudget) {
      truncated = true;
      stopped = true;
      break;
    }
    const room = bridgeRawCap - rawChecked;
    const slice = outEntries.slice(i, i + Math.min(LINK_KEYSET_PAGE, room));
    if (i + slice.length < outEntries.length && slice.length === room) truncated = true;
    for (const [id] of slice) seen.add(id);
    rawChecked += slice.length;
    const { visible: vis, closedHit } = await ctx.filterVisible(slice.map(([id]) => id));
    for (const [id, why] of slice) {
      const meta = vis.get(id);
      if (meta === undefined) continue;
      if (!recordVis(id, meta, why)) {
        stopped = true;
        break;
      }
    }
    if (closedHit) {
      truncated = true;
      stopped = true;
      break;
    }
    if (stopped) break;
  }

  const streams = await openIncomingStreams(tx, bridgeId, RELATED_KINDS, bridgeId);
  while (
    !stopped &&
    visible.size < visibleEdgeCap &&
    rawChecked < bridgeRawCap &&
    ctx.closedSeen.size < ctx.closedBudget
  ) {
    const want = Math.min(LINK_KEYSET_PAGE, bridgeRawCap - rawChecked);
    const { items: rawBatch, hasMore } = await streams.nextBatch(want);
    if (rawBatch.length === 0) break;
    const fresh = rawBatch.filter(item => !seen.has(item.id));
    for (const item of fresh) seen.add(item.id);
    rawChecked += fresh.length;
    if (fresh.length === 0) {
      if (!hasMore) break;
      continue;
    }
    const { visible: vis, closedHit } = await ctx.filterVisible(fresh.map(item => item.id));
    for (const item of fresh) {
      const meta = vis.get(item.id);
      if (meta === undefined) continue;
      if (!recordVis(item.id, meta, inWhy(item.kind))) {
        stopped = true;
        break;
      }
    }
    if (closedHit) {
      truncated = true;
      stopped = true;
      break;
    }
    if ((visible.size >= visibleEdgeCap || rawChecked >= bridgeRawCap) && hasMore) {
      truncated = true;
      stopped = true;
      break;
    }
  }
  if (streams.hasMore()) truncated = true;
  return { visible, hitBound: truncated };
}

interface BeyondEntry {
  kind: "hop2" | "tag";
  meta: PlaceMeta;
  score: number;
  why: RelatedWhy;
  tag?: string;
  via?: { id: Id; name: string; why: RelatedWhy };
}

/** GR8: reads rarest non-neutral shared tags strictly over visible notes (never materializing quadratic edges). */
async function rankSharedTags(
  tx: KernelReader,
  ctx: VisibilityContext,
  targetId: Id,
  hop1Map: Map<Id, Hop1Entry>,
  hop2Map: Map<Id, Hop2Acc>,
): Promise<{ tagEntries: BeyondEntry[]; hitBound: boolean }> {
  const rawTargetTags = await tx.tagsOfAtom(targetId);
  if (rawTargetTags.length === 0) return { tagEntries: [], hitBound: false };

  const targetTagByKey = new Map<string, { display: string; rank: number }>();
  for (const r of rawTargetTags) {
    const rank = TAG_SOURCE_RANK[r.source];
    const prev = targetTagByKey.get(r.tag_key);
    if (prev === undefined || rank < prev.rank) {
      targetTagByKey.set(r.tag_key, { display: r.display, rank });
    }
  }

  interface TagInfo {
    tagKey: string;
    targetDisplay: string;
    count: number;
    truncated: boolean;
    spellings: Map<string, number>;
    others: Map<Id, PlaceMeta>;
  }

  const tagInfos: TagInfo[] = [];
  const knownVisibleNotes = new Set<Id>([targetId]);
  let hitBound = false;

  for (const [tagKey, { display: targetDisplay }] of targetTagByKey) {
    if (ctx.closedSeen.size >= ctx.closedBudget) {
      hitBound = true;
      break;
    }
    const spellings = new Map<string, number>([[targetDisplay, 1]]);
    const others = new Map<Id, PlaceMeta>();
    const seenBest = new Map<Id, { display: string; rank: number; counted: boolean }>();
    let rawChecked = 0;
    let truncated = false;
    let afterAtomId = "";
    let afterSource = "";

    for (;;) {
      if (
        others.size + 1 >= linkBounds.tagRelatedPerTagMax ||
        rawChecked >= linkBounds.tagRelatedRawMax ||
        ctx.closedSeen.size >= ctx.closedBudget
      ) {
        truncated = true;
        break;
      }
      const want = Math.min(LINK_KEYSET_PAGE, linkBounds.tagRelatedRawMax - rawChecked);
      const page = await tx.tagAtomIdsPage(tagKey, afterAtomId, want, afterSource || undefined);
      if (page.length === 0) break;

      const bestByAtom = new Map<Id, { display: string; rank: number }>();
      for (const r of page) {
        if (r.atom_id === targetId) continue;
        const rank = TAG_SOURCE_RANK[r.source];
        const prevSeen = seenBest.get(r.atom_id);
        if (prevSeen !== undefined) {
          if (rank < prevSeen.rank) {
            if (prevSeen.counted) {
              const oldCount = (spellings.get(prevSeen.display) ?? 1) - 1;
              if (oldCount <= 0) spellings.delete(prevSeen.display);
              else spellings.set(prevSeen.display, oldCount);
              spellings.set(r.display, (spellings.get(r.display) ?? 0) + 1);
            }
            prevSeen.display = r.display;
            prevSeen.rank = rank;
          }
          continue;
        }
        const prev = bestByAtom.get(r.atom_id);
        if (prev === undefined || rank < prev.rank) {
          bestByAtom.set(r.atom_id, { display: r.display, rank });
        }
      }
      const last = page[page.length - 1]!;
      afterAtomId = last.atom_id;
      afterSource = last.source;

      const freshIds = [...bestByAtom.keys()];
      for (const [id, info] of bestByAtom) seenBest.set(id, { ...info, counted: false });
      rawChecked += freshIds.length;

      if (freshIds.length > 0) {
        const { visible, closedHit } = await ctx.filterVisible(freshIds);
        for (const id of freshIds) {
          const meta = visible.get(id);
          if (meta === undefined) continue;
          if (others.size + 1 >= linkBounds.tagRelatedPerTagMax) {
            truncated = true;
            break;
          }
          const display = bestByAtom.get(id)!.display;
          others.set(id, meta);
          knownVisibleNotes.add(id);
          spellings.set(display, (spellings.get(display) ?? 0) + 1);
          const rec = seenBest.get(id);
          if (rec !== undefined) rec.counted = true;
        }
        if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && page.length === want)) {
          truncated = true;
          break;
        }
      }

      if (page.length < want) break;
      if (rawChecked >= linkBounds.tagRelatedRawMax || others.size + 1 >= linkBounds.tagRelatedPerTagMax) {
        truncated = true;
        break;
      }
    }

    if (truncated) hitBound = true;
    tagInfos.push({
      tagKey,
      targetDisplay,
      count: others.size + 1,
      truncated,
      spellings,
      others,
    });
  }

  // Compute bounded visible markdown-note count up to `2 * maxTagCount` to detect neutral (> 50%) tags.
  let maxTagCount = 0;
  for (const info of tagInfos) {
    if (!info.truncated && info.count >= 2 && info.count > maxTagCount) {
      maxTagCount = info.count;
    }
  }

  let visibleNotesTotal = knownVisibleNotes.size;
  let countTruncated = false;
  if (maxTagCount >= 2 && visibleNotesTotal < 2 * maxTagCount) {
    const targetTotal = 2 * maxTagCount;
    const mdTypes = await tx.markdownTypeNames();
    const mdTypeSet = new Set(mdTypes);

    // First scan caller's narrow scope (`placeIds` if place-scoped, else `own` directory).
    const narrowRoots = ctx.placeIds !== undefined ? [...ctx.placeIds] : ctx.own !== undefined ? [ctx.own] : [];
    if (narrowRoots.length > 0) {
      const scan = await tx.scanPlacesAs(ctx.user, narrowRoots, {
        permission: "atom.get",
        order: "breadth",
        limit: 2_000,
        maxVisited: 2_000,
        allow: place =>
          (ctx.exact !== true || ctx.placeIds?.has(place.id) === true) &&
          scopeAllowsPlace(ctx.scope, place, "atom.get"),
      });
      const mdCandidateIds = scan.places.filter(p => mdTypeSet.has(p.type) && !knownVisibleNotes.has(p.id)).map(p => p.id);
      for (const rootId of narrowRoots) {
        if (!knownVisibleNotes.has(rootId)) mdCandidateIds.push(rootId);
      }
      for (let i = 0; i < mdCandidateIds.length && knownVisibleNotes.size < targetTotal; i += LINK_KEYSET_PAGE) {
        if (ctx.closedSeen.size >= ctx.closedBudget) {
          countTruncated = true;
          break;
        }
        const { visible, closedHit } = await ctx.filterVisible(mdCandidateIds.slice(i, i + LINK_KEYSET_PAGE));
        for (const [id, meta] of visible) {
          if (mdTypeSet.has(meta.type)) knownVisibleNotes.add(id);
          if (knownVisibleNotes.size >= targetTotal) break;
        }
        if (closedHit) {
          countTruncated = true;
          break;
        }
      }
      if (scan.truncated && knownVisibleNotes.size < targetTotal) countTruncated = true;
    }

    // For unbound callers, continue via bounded `atomIdsByTypesPage` until `2 * maxTagCount` visible notes are seen.
    if (ctx.placeIds === undefined && !countTruncated && knownVisibleNotes.size < targetTotal) {
      let afterId = "";
      for (;;) {
        if (ctx.closedSeen.size >= ctx.closedBudget) {
          countTruncated = true;
          break;
        }
        const page = await tx.atomIdsByTypesPage(mdTypes, afterId, LINK_KEYSET_PAGE);
        if (page.length === 0) break;
        afterId = page[page.length - 1]!;
        const fresh = page.filter(id => !knownVisibleNotes.has(id));
        if (fresh.length > 0) {
          const { visible, closedHit } = await ctx.filterVisible(fresh);
          for (const id of visible.keys()) {
            knownVisibleNotes.add(id);
            if (knownVisibleNotes.size >= targetTotal) break;
          }
          if (knownVisibleNotes.size >= targetTotal) break;
          if (closedHit) {
            countTruncated = true;
            break;
          }
        }
        if (page.length < LINK_KEYSET_PAGE) break;
      }
    }
    visibleNotesTotal = knownVisibleNotes.size;
  }

  // Pick rarest non-neutral shared tag per visible candidate not already in hop1 or hop2.
  const bestByCand = new Map<Id, { meta: PlaceMeta; count: number; tagKey: string; display: string }>();
  for (const info of tagInfos) {
    if (info.count < 2) continue;
    const isNeutral = !info.truncated && !countTruncated && info.count * 2 > visibleNotesTotal;
    if (isNeutral) continue;
    const winningDisplay = pickWinningTagDisplay(info.spellings, info.targetDisplay);
    for (const [candId, meta] of info.others) {
      if (candId === targetId || hop1Map.has(candId) || hop2Map.has(candId)) continue;
      const cur = bestByCand.get(candId);
      if (
        cur === undefined ||
        info.count < cur.count ||
        (info.count === cur.count && compareCodePoints(info.tagKey, cur.tagKey) < 0)
      ) {
        bestByCand.set(candId, { meta, count: info.count, tagKey: info.tagKey, display: winningDisplay });
      }
    }
  }

  const tagEntries: BeyondEntry[] = [...bestByCand.values()].map(c => ({
    kind: "tag",
    meta: c.meta,
    score: 1 / Math.log2(Math.max(1, c.count) + 1),
    why: "shares tag",
    tag: c.display,
  }));
  return { tagEntries, hitBound };
}

/** Step 2: expand up to `hop1SeedsMax` visible non-leaf bridges and rank 2-step candidates by visible hub weight. */
async function rankSecondStep(
  tx: KernelReader,
  ctx: VisibilityContext,
  targetId: Id,
  hop1Map: Map<Id, Hop1Entry>,
  hop1Sorted: Hop1Entry[],
): Promise<{ hop2Map: Map<Id, Hop2Acc>; hop2Sorted: Hop2Acc[]; hitBound: boolean }> {
  const nonLeafSeeds = hop1Sorted.filter(e => !ctx.isLeaf(e.meta));
  const seeds = nonLeafSeeds.slice(0, linkBounds.hop1SeedsMax);
  let hitBound = nonLeafSeeds.length > linkBounds.hop1SeedsMax;

  const hop2Map = new Map<Id, Hop2Acc>();
  let visibleCount = hop1Map.size;

  for (const seed of seeds) {
    if (ctx.closedSeen.size >= ctx.closedBudget || visibleCount >= linkBounds.visibleMax) {
      hitBound = true;
      break;
    }
    const bridgeId = seed.meta.id;
    const bridge = await readBridge(tx, ctx, bridgeId);
    if (bridge.hitBound) hitBound = true;

    // Strictly visible distinct neighbour count within this bounded read (never raw SQL degree).
    const bridgeWeight = 1 / Math.log2(Math.max(1, bridge.visible.size) + 1);
    for (const [candId, { meta, why: viaWhy }] of bridge.visible) {
      if (candId === targetId || hop1Map.has(candId)) continue;
      const existing = hop2Map.get(candId);
      if (existing === undefined) {
        if (visibleCount >= linkBounds.visibleMax) {
          hitBound = true;
          continue;
        }
        visibleCount++;
        hop2Map.set(candId, {
          meta,
          score: bridgeWeight,
          bestWeight: bridgeWeight,
          viaId: bridgeId,
          viaName: seed.meta.name,
          viaWhy,
          why: seed.why,
        });
      } else {
        existing.score += bridgeWeight;
        if (
          bridgeWeight > existing.bestWeight ||
          (bridgeWeight === existing.bestWeight && compareCodePoints(bridgeId, existing.viaId) < 0)
        ) {
          existing.bestWeight = bridgeWeight;
          existing.viaId = bridgeId;
          existing.viaName = seed.meta.name;
          existing.viaWhy = viaWhy;
          existing.why = seed.why;
        }
      }
    }
  }

  const hop2Sorted = [...hop2Map.values()].sort(
    (a, b) =>
      (Math.abs(b.score - a.score) > 1e-12 ? b.score - a.score : 0) ||
      compareNewestThenId(a.meta, b.meta),
  );
  return { hop2Map, hop2Sorted, hitBound };
}

/** Shapes the final `limit`-bounded response with clipped paths and names. */
async function shapeRelated(
  ctx: VisibilityContext,
  hop1Sorted: Hop1Entry[],
  beyondSorted: BeyondEntry[],
  limit: number,
  hitBound: boolean,
  catchingUp: boolean,
): Promise<RelatedOutcome> {
  const knownNames = new Map<Id, string>();
  const h1 = hop1Sorted.slice(0, limit);
  const rest = beyondSorted.slice(0, Math.max(0, limit - h1.length));
  for (const e of h1) knownNames.set(e.meta.id, e.meta.name);
  for (const e of rest) knownNames.set(e.meta.id, e.meta.name);

  const related: RelatedItem[] = [];
  for (const e of h1) {
    const path = ctx.clipPath(e.meta);
    related.push({ id: e.meta.id, name: e.meta.name, path, names: await ctx.namesForPath(path, knownNames), why: e.why });
  }
  for (const e of rest) {
    const path = ctx.clipPath(e.meta);
    related.push({
      id: e.meta.id,
      name: e.meta.name,
      path,
      names: await ctx.namesForPath(path, knownNames),
      why: e.why,
      ...(e.tag !== undefined ? { tag: e.tag } : {}),
      ...(e.via !== undefined ? { via: e.via } : {}),
    });
  }
  return {
    related,
    more: hop1Sorted.length + beyondSorted.length > limit || hitBound,
    ...(catchingUp ? { catching_up: true as const } : {}),
  };
}

/** GR5, GR6, GR8: reads bounded 1–2 hop and rarest-shared-tag related atoms in one `kernel.reading` snapshot. */
export async function readRelated(
  tx: KernelReader,
  asker: Asker,
  targetId: Id,
  opts: { excludeSignIn: boolean; limit?: number; beyond?: boolean },
): Promise<RelatedOutcome> {
  const ctx = await openVisibilityContext(tx, asker, targetId, "related", opts.excludeSignIn);
  const catchingUp = await isLinkSweepCatchingUp(tx);
  const limit = opts.limit ?? RELATED_LIMIT_DEFAULT;
  const near = await readNearest(tx, ctx, targetId);
  const second = await rankSecondStep(tx, ctx, targetId, near.hop1Map, near.hop1Sorted);
  const shared = await rankSharedTags(tx, ctx, targetId, near.hop1Map, second.hop2Map);
  const beyondSorted: BeyondEntry[] = [
    ...second.hop2Sorted.map(e => ({
      kind: "hop2" as const,
      meta: e.meta,
      score: e.score,
      why: e.why,
      via: { id: e.viaId, name: e.viaName, why: e.viaWhy },
    })),
    ...shared.tagEntries,
  ].sort(
    (a, b) =>
      (Math.abs(b.score - a.score) > 1e-12 ? b.score - a.score : 0) ||
      (a.kind === b.kind ? 0 : a.kind === "hop2" ? -1 : 1) ||
      compareNewestThenId(a.meta, b.meta),
  );
  const shownHop1 = opts.beyond === true ? [] : near.hop1Sorted;
  return await shapeRelated(
    ctx,
    shownHop1,
    beyondSorted,
    limit,
    near.hitBound || second.hitBound || shared.hitBound,
    catchingUp,
  );
}

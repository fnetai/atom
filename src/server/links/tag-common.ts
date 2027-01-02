// GR8: shared bounded visible markdown-note counter and neutrality predicate used by both
// `Related` (`rankSharedTags`) and `GET /api/v1/tags/notes` (`common: boolean`).
// `common` checks `> 50%` up to `visibleMax` (1,000); `Related` also drops any tag that reaches
// `tagRelatedPerTagMax` (100) visible notes unconditionally, even when it is `<= 50%`.

import type { Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { scopeAllowsPlace } from "../activity/access";
import { LINK_KEYSET_PAGE, type CallerVisibility } from "./visible";

/** True only when the tag appears on more than half of visible markdown notes (within bounds). */
export function isCommonTagCount(
  tagCount: number,
  tagTruncated: boolean,
  visibleNotesTotal: number,
  countTruncated: boolean,
): boolean {
  return tagCount >= 2 && !tagTruncated && !countTruncated && tagCount * 2 > visibleNotesTotal;
}

/**
 * Counts visible markdown notes up to `targetTotal` (`2 * maxTagCount`), strictly over what this
 * caller may `atom.get` inside `ctx.under` / `ctx.placeIds` / `ctx.own` / full scope.
 */
export async function countVisibleMarkdownNotesUpTo(
  tx: KernelReader,
  ctx: Pick<
    CallerVisibility,
    "under" | "placeIds" | "own" | "user" | "exact" | "scope" | "closedSeen" | "closedBudget" | "filterVisible"
  >,
  targetTotal: number,
  knownVisibleNotes: Set<Id>,
): Promise<{ total: number; truncated: boolean }> {
  if (knownVisibleNotes.size >= targetTotal) {
    return { total: knownVisibleNotes.size, truncated: false };
  }

  const mdTypes = await tx.markdownTypeNames();
  const mdTypeSet = new Set(mdTypes);
  let countTruncated = false;

  // Exact place-scoped callers only hold the explicitly granted IDs themselves.
  if (ctx.placeIds !== undefined && ctx.exact && ctx.under === null) {
    const candidates = [...ctx.placeIds].filter(id => !knownVisibleNotes.has(id));
    for (let i = 0; i < candidates.length && knownVisibleNotes.size < targetTotal; i += LINK_KEYSET_PAGE) {
      if (ctx.closedSeen.size >= ctx.closedBudget) {
        countTruncated = true;
        break;
      }
      const { visible, closedHit } = await ctx.filterVisible(candidates.slice(i, i + LINK_KEYSET_PAGE));
      for (const [id, meta] of visible) {
        if (mdTypeSet.has(meta.type)) knownVisibleNotes.add(id);
        if (knownVisibleNotes.size >= targetTotal) break;
      }
      if (closedHit) {
        countTruncated = true;
        break;
      }
    }
    return { total: knownVisibleNotes.size, truncated: countTruncated };
  }

  const narrowRoots =
    ctx.under !== null
      ? [ctx.under.id]
      : ctx.placeIds !== undefined
        ? [...ctx.placeIds]
        : ctx.own !== undefined
          ? [ctx.own]
          : [];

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
    const mdCandidateIds = scan.places
      .filter(p => mdTypeSet.has(p.type) && !knownVisibleNotes.has(p.id))
      .map(p => p.id);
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

  // Only unbound callers without `under` continue across all markdown atoms via `atomIdsByTypesPage`.
  if (ctx.under === null && ctx.placeIds === undefined && !countTruncated && knownVisibleNotes.size < targetTotal) {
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

  return { total: knownVisibleNotes.size, truncated: countTruncated };
}

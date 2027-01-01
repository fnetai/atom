// GR8 (Format 20): strictly visible-only tag reads (`GET /api/v1/tags` and `GET /api/v1/tags/notes`).
// Zero-oracle guarantee: membership, counts, winning display spellings, ordering, and pagination
// reflect strictly the notes this caller may `atom.get` — never hidden notes' tags, counts, or spellings.

import { AtomError, type Id } from "../../../contract/model";
import type { KernelReader, PlaceMeta } from "../../kernel/kernel";
import { normalizeTag, normalizeTagQuery, pickWinningTagDisplay, type TagSource } from "../../kernel/tags";
import { drawLinkBudget } from "../../kernel/search-rank";
import { scopeAllowsPlace } from "../activity/access";
import type { Asker } from "../asker";
import { countVisibleMarkdownNotesUpTo, isCommonTagCount } from "./tag-common";
import { readSupersededForPage } from "./superseded";
import {
  compareCodePoints,
  compareNewestThenId,
  LINK_KEYSET_PAGE,
  linkBounds,
  openCallerVisibility,
  type CallerVisibility,
} from "./visible";

export const TAGS_LIMIT_DEFAULT = 50;
export const TAGS_LIMIT_MAX = 100;
export const TAG_NOTES_LIMIT_DEFAULT = 50;
export const TAG_NOTES_LIMIT_MAX = 100;

const NARROW_SCAN_LIMIT = 2_000;

const SOURCE_RANK: Record<TagSource, number> = {
  frontmatter: 0,
  agent: 1,
  suggested: 2,
};

export interface TagCountItem {
  tag: string;
  tag_key: string;
  count: number;
}

export interface TagsOutcome {
  tags: TagCountItem[];
  more: boolean;
}

export interface TagNoteItem {
  id: Id;
  name: string;
  type: string;
  path: Id[];
  names: string[];
  updated_at: string;
  superseded?: true;
}

export interface TagNotesOutcome {
  tag: string;
  tag_key: string;
  notes: TagNoteItem[];
  more: boolean;
  common: boolean;
}

function isAtOrUnderPath(path: string, rootPath: string): boolean {
  return path === rootPath || path.startsWith(`${rootPath}/`);
}

function bumpSpelling(map: Map<string, number>, display: string): void {
  map.set(display, (map.get(display) ?? 0) + 1);
}

function swapSpelling(map: Map<string, number>, oldDisplay: string, newDisplay: string): void {
  if (oldDisplay === newDisplay) return;
  const oldCount = (map.get(oldDisplay) ?? 1) - 1;
  if (oldCount <= 0) map.delete(oldDisplay);
  else map.set(oldDisplay, oldCount);
  bumpSpelling(map, newDisplay);
}

/** Scans the caller's narrow scope (`under` or `placeIds`) for visible atom IDs (returns `null` if truncated). */
async function scanNarrowVisibleIds(tx: KernelReader, ctx: CallerVisibility): Promise<Id[] | null> {
  const roots = ctx.under !== null ? [ctx.under.id] : ctx.placeIds !== undefined ? [...ctx.placeIds] : null;
  if (roots === null || roots.length === 0) return roots === null ? null : [];
  if (ctx.placeIds !== undefined && ctx.exact && ctx.under === null) {
    const { visible } = await ctx.filterVisible(roots);
    return [...visible.keys()];
  }
  const scan = await tx.scanPlacesAs(ctx.user, roots, {
    permission: "atom.get",
    order: "breadth",
    limit: NARROW_SCAN_LIMIT,
    maxVisited: NARROW_SCAN_LIMIT,
    allow: place =>
      (ctx.exact !== true || ctx.placeIds?.has(place.id) === true) &&
      scopeAllowsPlace(ctx.scope, place, "atom.get"),
  });
  if (scan.truncated) return null;
  const candidateIds = [...roots, ...scan.places.map(p => p.id)];
  const { visible, closedHit } = await ctx.filterVisible(candidateIds);
  if (closedHit) return null;
  return [...visible.keys()];
}

/**
 * GR8: returns strictly visible notes tagged with `rawTag`, ordered newest-first (`updated_at DESC, id ASC`).
 * Winning display spelling comes strictly from visible matched notes (falling back to caller's spelling).
 */
export async function readTagNotes(
  tx: KernelReader,
  asker: Asker,
  rawTag: string,
  opts: { excludeSignIn: boolean; limit?: number; under?: Id },
): Promise<TagNotesOutcome> {
  const parsed = normalizeTag(rawTag);
  if (parsed === null) throw new AtomError("input.invalid", "tag must be a valid non-empty tag");
  const limit = opts.limit ?? TAG_NOTES_LIMIT_DEFAULT;

  const ctx = await openCallerVisibility(tx, asker, {
    op: "tag-notes",
    budgetKey: parsed.tag_key,
    excludeSignIn: opts.excludeSignIn,
    underId: opts.under,
  });
  const filteredBudget = drawLinkBudget(
    linkBounds.tagFilteredOutMax,
    linkBounds.closedFixed,
    asker.user,
    "tag-notes:filtered",
    parsed.tag_key,
  );

  const matched = new Map<Id, { meta: PlaceMeta; display: string }>();
  const spellings = new Map<string, number>();
  let hitBound = false;

  const narrowIds = await scanNarrowVisibleIds(tx, ctx);
  if (narrowIds !== null) {
    if (narrowIds.length > 0) {
      const visibleMap = (await ctx.filterVisible(narrowIds)).visible;
      const rows = await tx.tagsOfAtoms(narrowIds);
      const bestByAtom = new Map<Id, { display: string; rank: number }>();
      for (const r of rows) {
        if (r.tag_key !== parsed.tag_key) continue;
        const rank = SOURCE_RANK[r.source];
        const prev = bestByAtom.get(r.atom_id);
        if (prev === undefined || rank < prev.rank) {
          bestByAtom.set(r.atom_id, { display: r.display, rank });
        }
      }
      for (const [atomId, { display }] of bestByAtom) {
        const meta = visibleMap.get(atomId);
        if (meta === undefined) continue;
        matched.set(atomId, { meta, display });
        bumpSpelling(spellings, display);
      }
    }
  } else {
    let afterAtomId = "";
    let afterSource = "";
    let filteredOut = 0;
    const seenBest = new Map<Id, { display: string; rank: number }>();

    for (;;) {
      if (matched.size >= linkBounds.visibleMax || ctx.closedSeen.size >= ctx.closedBudget) {
        hitBound = true;
        break;
      }
      const page = await tx.tagAtomIdsPage(parsed.tag_key, afterAtomId, LINK_KEYSET_PAGE, afterSource || undefined);
      if (page.length === 0) break;

      const bestByAtom = new Map<Id, { display: string; rank: number }>();
      for (const r of page) {
        const rank = SOURCE_RANK[r.source];
        const prevSeen = seenBest.get(r.atom_id);
        if (prevSeen !== undefined) {
          if (rank < prevSeen.rank) {
            const existing = matched.get(r.atom_id);
            if (existing !== undefined) {
              swapSpelling(spellings, prevSeen.display, r.display);
              existing.display = r.display;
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

      let candidateIds = [...bestByAtom.keys()];
      for (const [id, info] of bestByAtom) seenBest.set(id, { ...info });

      if (ctx.under !== null && candidateIds.length > 0) {
        const metas = await tx.atomPlacesMeta(candidateIds);
        const inside: Id[] = [];
        for (const id of candidateIds) {
          const meta = metas.get(id);
          if (meta === undefined || !isAtOrUnderPath(meta.path, ctx.under.path)) {
            filteredOut++;
            continue;
          }
          inside.push(id);
        }
        candidateIds = inside;
        if (filteredOut >= filteredBudget) {
          if (candidateIds.length > 0) {
            const { visible } = await ctx.filterVisible(candidateIds);
            for (const id of candidateIds) {
              const meta = visible.get(id);
              if (meta === undefined || matched.size >= linkBounds.visibleMax) continue;
              const display = bestByAtom.get(id)!.display;
              matched.set(id, { meta, display });
              bumpSpelling(spellings, display);
            }
          }
          hitBound = true;
          break;
        }
      }

      if (candidateIds.length > 0) {
        const { visible, closedHit } = await ctx.filterVisible(candidateIds);
        for (const id of candidateIds) {
          const meta = visible.get(id);
          if (meta === undefined) continue;
          if (matched.size >= linkBounds.visibleMax) {
            hitBound = true;
            break;
          }
          const display = bestByAtom.get(id)!.display;
          matched.set(id, { meta, display });
          bumpSpelling(spellings, display);
        }
        if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && page.length === LINK_KEYSET_PAGE)) {
          hitBound = true;
          break;
        }
      }

      if (page.length < LINK_KEYSET_PAGE) break;
    }
  }

  const winningTag = pickWinningTagDisplay(spellings, parsed.display);
  const sorted = [...matched.values()].sort((a, b) => compareNewestThenId(a.meta, b.meta));
  const slice = sorted.slice(0, limit);
  const sup = await readSupersededForPage(
    tx,
    asker,
    slice.map(e => e.meta.id),
    { excludeSignIn: opts.excludeSignIn, own: ctx.own, placeIds: ctx.placeIds, exact: ctx.exact },
  );
  const knownNames = new Map<Id, string>(slice.map(e => [e.meta.id, e.meta.name]));
  const notes: TagNoteItem[] = [];
  for (const e of slice) {
    const path = ctx.clipPath(e.meta);
    notes.push({
      id: e.meta.id,
      name: e.meta.name,
      type: e.meta.type,
      path,
      names: await ctx.namesForPath(path, knownNames),
      updated_at: e.meta.updated_at,
      ...(sup.byTarget.has(e.meta.id) ? { superseded: true as const } : {}),
    });
  }

  let common = false;
  if (!hitBound && matched.size >= 2) {
    const counted = await countVisibleMarkdownNotesUpTo(tx, ctx, 2 * matched.size, new Set(matched.keys()));
    common = isCommonTagCount(matched.size, hitBound, counted.total, counted.truncated);
  }

  return {
    tag: winningTag,
    tag_key: parsed.tag_key,
    notes,
    more: sorted.length > limit || hitBound,
    common,
  };
}

/**
 * GR8: returns strictly visible tags with visible-only counts and winning visible display spellings.
 * Zero `COUNT(*)`: hidden notes never affect tag membership, counts, winning spellings, or sort order.
 */
export async function readTags(
  tx: KernelReader,
  asker: Asker,
  opts: { excludeSignIn: boolean; prefix?: string; limit?: number; under?: Id },
): Promise<TagsOutcome> {
  let prefix: string | undefined;
  if (opts.prefix !== undefined) {
    const normalized = normalizeTagQuery(opts.prefix);
    if (normalized === null) throw new AtomError("input.invalid", "prefix must be a valid tag prefix");
    prefix = normalized;
  }
  const limit = opts.limit ?? TAGS_LIMIT_DEFAULT;

  const ctx = await openCallerVisibility(tx, asker, {
    op: "tags",
    budgetKey: prefix ?? "",
    excludeSignIn: opts.excludeSignIn,
    underId: opts.under,
  });
  const scanBudget = drawLinkBudget(
    linkBounds.tagScanRowsMax,
    linkBounds.closedFixed,
    asker.user,
    "tags:scan",
    prefix ?? "",
  );
  const filteredBudget = drawLinkBudget(
    linkBounds.tagFilteredOutMax,
    linkBounds.closedFixed,
    asker.user,
    "tags:filtered",
    prefix ?? "",
  );

  interface TagAgg {
    count: number;
    spellings: Map<string, number>;
    fallback: string;
  }
  const byKey = new Map<string, TagAgg>();
  const addVisible = (tagKey: string, display: string) => {
    let agg = byKey.get(tagKey);
    if (agg === undefined) {
      agg = { count: 0, spellings: new Map(), fallback: display };
      byKey.set(tagKey, agg);
    }
    agg.count++;
    bumpSpelling(agg.spellings, display);
  };

  let hitBound = false;

  const narrowIds = await scanNarrowVisibleIds(tx, ctx);
  if (narrowIds !== null) {
    if (narrowIds.length > 0) {
      const visibleMap = (await ctx.filterVisible(narrowIds)).visible;
      const rows = await tx.tagsOfAtoms(narrowIds);
      const bestByAtomTag = new Map<string, { atomId: Id; tagKey: string; display: string; rank: number }>();
      for (const r of rows) {
        if (prefix !== undefined && !r.tag_key.startsWith(prefix)) continue;
        const k = `${r.atom_id}\0${r.tag_key}`;
        const rank = SOURCE_RANK[r.source];
        const prev = bestByAtomTag.get(k);
        if (prev === undefined || rank < prev.rank) {
          bestByAtomTag.set(k, { atomId: r.atom_id, tagKey: r.tag_key, display: r.display, rank });
        }
      }
      for (const entry of bestByAtomTag.values()) {
        if (!visibleMap.has(entry.atomId)) continue;
        addVisible(entry.tagKey, entry.display);
      }
    }
  } else {
    let afterKey = "";
    let afterAtomId = "";
    let afterSource = "";
    let scannedRows = 0;
    let filteredOut = 0;
    const seenBestAtomTag = new Map<string, { display: string; rank: number; counted: boolean }>();

    for (;;) {
      if (
        ctx.closedSeen.size >= ctx.closedBudget ||
        scannedRows >= scanBudget ||
        filteredOut >= filteredBudget
      ) {
        hitBound = true;
        break;
      }
      const page = await tx.tagKeyPage({
        prefix,
        afterKey,
        afterAtomId,
        afterSource: afterSource || undefined,
        limit: LINK_KEYSET_PAGE,
      });
      if (page.length === 0) break;

      const bestInPage = new Map<string, { atomId: Id; tagKey: string; display: string; rank: number }>();
      for (const r of page) {
        const k = `${r.atom_id}\0${r.tag_key}`;
        const rank = SOURCE_RANK[r.source];
        const prevSeen = seenBestAtomTag.get(k);
        if (prevSeen !== undefined) {
          if (rank < prevSeen.rank) {
            if (prevSeen.counted) {
              const agg = byKey.get(r.tag_key);
              if (agg !== undefined) swapSpelling(agg.spellings, prevSeen.display, r.display);
            }
            prevSeen.display = r.display;
            prevSeen.rank = rank;
          }
          continue;
        }
        const prev = bestInPage.get(k);
        if (prev === undefined || rank < prev.rank) {
          bestInPage.set(k, { atomId: r.atom_id, tagKey: r.tag_key, display: r.display, rank });
        }
      }
      const last = page[page.length - 1]!;
      afterKey = last.tag_key;
      afterAtomId = last.atom_id;
      afterSource = last.source;

      const entries = [...bestInPage.values()];
      for (const [k, e] of bestInPage) seenBestAtomTag.set(k, { display: e.display, rank: e.rank, counted: false });

      let uniqueAtomIds = [...new Set(entries.map(e => e.atomId))];
      let allowedAtoms: Set<Id> | null = null;
      if (ctx.under !== null && uniqueAtomIds.length > 0) {
        const metas = await tx.atomPlacesMeta(uniqueAtomIds);
        allowedAtoms = new Set<Id>();
        for (const id of uniqueAtomIds) {
          const meta = metas.get(id);
          if (meta === undefined || !isAtOrUnderPath(meta.path, ctx.under.path)) {
            filteredOut++;
            continue;
          }
          allowedAtoms.add(id);
        }
        uniqueAtomIds = [...allowedAtoms];
      }

      const visibleMap =
        uniqueAtomIds.length > 0 ? await ctx.filterVisible(uniqueAtomIds) : { visible: new Map<Id, PlaceMeta>(), closedHit: false };

      for (const entry of entries) {
        if (scannedRows >= scanBudget) {
          hitBound = true;
          break;
        }
        scannedRows++;
        if (allowedAtoms !== null && !allowedAtoms.has(entry.atomId)) continue;
        if (!visibleMap.visible.has(entry.atomId)) continue;
        if (!byKey.has(entry.tagKey) && byKey.size >= linkBounds.visibleMax) {
          hitBound = true;
          continue;
        }
        addVisible(entry.tagKey, entry.display);
        const rec = seenBestAtomTag.get(`${entry.atomId}\0${entry.tagKey}`);
        if (rec !== undefined) rec.counted = true;
      }

      if (
        visibleMap.closedHit ||
        (ctx.closedSeen.size >= ctx.closedBudget && page.length === LINK_KEYSET_PAGE) ||
        (scannedRows >= scanBudget && page.length === LINK_KEYSET_PAGE) ||
        (filteredOut >= filteredBudget && page.length === LINK_KEYSET_PAGE)
      ) {
        hitBound = true;
        break;
      }
      if (page.length < LINK_KEYSET_PAGE) break;
    }
  }

  const sorted = [...byKey.entries()].sort((a, b) => b[1].count - a[1].count || compareCodePoints(a[0], b[0]));
  const tags: TagCountItem[] = sorted.slice(0, limit).map(([tag_key, agg]) => ({
    tag: pickWinningTagDisplay(agg.spellings, agg.fallback),
    tag_key,
    count: agg.count,
  }));

  return {
    tags,
    more: sorted.length > limit || hitBound,
  };
}

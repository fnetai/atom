// GR4, GR5, GR6, GR7 (d5): doc-free read helpers for outgoing `links`, `backlinks`, and bounded
// 1–2 hop `related` atoms, sharing one `kernel.reading` snapshot, live permission filtering on
// both ends, `SR14`/`AG2` place clipping, and `drawLinkBudget` closed-answer bounds.

import { AtomError, type Id } from "../../../contract/model";
import { EDGE_CAP_PER_KIND, type EdgeKind } from "../../kernel/edges";
import { LIST_LOOK_AT_MOST, type KernelReader, type PlaceMeta } from "../../kernel/kernel";
import { SEPARATOR } from "../../kernel/rules";
import { drawLinkBudget } from "../../kernel/search-rank";
import { within, type Asker } from "../asker";
import { directoryOf } from "../directory";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { isPlaceScoped, placesOf } from "../places";
import { searchAlso } from "../search/predicate";
import { isLinkSweepCatchingUp } from "./sweep";

export const BACKLINKS_LIMIT_DEFAULT = 50;
export const BACKLINKS_LIMIT_MAX = 100;
export const RELATED_LIMIT_DEFAULT = 20;
export const RELATED_LIMIT_MAX = 50;
export const LINK_VISIBLE_MAX = 1_000;
export const RELATED_HOP1_SEEDS_MAX = 50;
export const RELATED_SEED_EDGES_MAX = 100;
export const RELATED_BRIDGE_RAW_MAX = 300;
const BACKLINK_KEYSET_PAGE = 100;

/** Live tunable bounds (tests may override temporarily via `withLinkBounds`). */
export const linkBounds: {
  closedCap: number;
  closedFixed: number | null;
  visibleMax: number;
  hop1SeedsMax: number;
  seedEdgesMax: number;
  bridgeRawMax: number;
} = {
  closedCap: LIST_LOOK_AT_MOST,
  closedFixed: null,
  visibleMax: LINK_VISIBLE_MAX,
  hop1SeedsMax: RELATED_HOP1_SEEDS_MAX,
  seedEdgesMax: RELATED_SEED_EDGES_MAX,
  bridgeRawMax: RELATED_BRIDGE_RAW_MAX,
};

/** Temporarily overrides `linkBounds` for deterministic boundary tests, restoring in `finally`. */
export async function withLinkBounds<T>(
  overrides: Partial<typeof linkBounds>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = { ...linkBounds };
  Object.assign(linkBounds, overrides);
  try {
    return await fn();
  } finally {
    Object.assign(linkBounds, prev);
  }
}

export type RelatedWhy = "links to" | "linked from" | "references" | "referenced by";

export interface OutgoingLinkItem {
  key: string;
  id: Id;
  name: string;
  path: Id[];
  kind: EdgeKind;
}

export interface BacklinkItem {
  id: Id;
  name: string;
  path: Id[];
  names: string[];
  kind: EdgeKind;
  updated_at: string;
}

export interface RelatedItem {
  id: Id;
  name: string;
  path: Id[];
  names: string[];
  why: RelatedWhy;
  via?: { id: Id; name: string; why: RelatedWhy };
}

export interface OutgoingLinksOutcome {
  links: OutgoingLinkItem[];
  more: boolean;
  catching_up?: true;
}

export interface BacklinksOutcome {
  backlinks: BacklinkItem[];
  more: boolean;
  catching_up?: true;
}

export interface RelatedOutcome {
  related: RelatedItem[];
  more: boolean;
  catching_up?: true;
}

const ALL_KINDS: readonly EdgeKind[] = ["link", "ref", "trigger"];
const KIND_RANK: Record<EdgeKind, number> = { link: 0, ref: 1, trigger: 2 };
const WHY_RANK: Record<RelatedWhy, number> = {
  "links to": 0,
  "linked from": 1,
  references: 2,
  "referenced by": 3,
};

/** SR14/SH10/SH18: same caller rule as `POST /api/v1/search` — refuses guests and app frame tokens. */
export function assertLinksCaller(asker: Asker): void {
  if (asker.how === "guest") throw new AtomError("permission.denied", "atom.get");
  if (
    asker.how === "token" &&
    (asker.scope === undefined || asker.scope.app !== undefined || !asker.scope.permissions.includes("atom.get"))
  ) {
    throw new AtomError("permission.denied", "atom.get");
  }
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNewestThenId(a: { updated_at: string; id: Id }, b: { updated_at: string; id: Id }): number {
  return (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) || compareCodePoints(a.id, b.id);
}

interface VisibilityContext {
  target: PlaceMeta;
  closedBudget: number;
  closedSeen: Set<Id>;
  filterVisible: (ids: readonly Id[]) => Promise<{ visible: Map<Id, PlaceMeta>; closedHit: boolean }>;
  clipPath: (meta: PlaceMeta) => Id[];
  namesForPath: (ids: readonly Id[], knownNames: Map<Id, string>) => Promise<string[]>;
  isLeaf: (meta: PlaceMeta) => boolean;
}

/**
 * Validates target `:id` with non-oracle `404 atom.not_found`, prepares batched live permission
 * filtering (`searchAlso` + `canMany` + `within(scope)` + `SR14` place containment), and returns
 * a single `drawLinkBudget` closed counter shared across the entire request.
 */
async function openVisibilityContext(
  tx: KernelReader,
  asker: Asker,
  targetId: Id,
  op: "links" | "backlinks" | "related",
  excludeSignIn: boolean,
): Promise<VisibilityContext> {
  const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn });
  const own = (await directoryOf(tx, asker.user))?.id;
  const scope = asker.scope;
  const bound = new Map<Id, boolean>();

  let placeIds: ReadonlySet<Id> | undefined;
  let exact = false;
  if (isPlaceScoped(asker)) {
    const signInId = excludeSignIn ? ((await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null) : null;
    const places = await placesOf(
      tx,
      asker,
      signInId === null ? undefined : p => p.id === signInId || p.path.includes(signInId),
    );
    placeIds = new Set(places.map(p => p.id));
    exact = scope?.exact === true;
  }

  const notFound = async (): Promise<never> => {
    const sys = await tx.placeByUrn("system");
    if (sys !== null) await tx.can(asker.user, "atom.get", sys.id);
    throw new AtomError("atom.not_found");
  };

  // Validate target `:id` first (non-oracle 404).
  const targetMeta = (await tx.atomPlacesMeta([targetId])).get(targetId);
  if (targetMeta === undefined) return await notFound();
  const targetPathIds = targetMeta.path.split(SEPARATOR);
  if (placeIds !== undefined) {
    if (exact) {
      if (!placeIds.has(targetMeta.id)) return await notFound();
    } else if (!targetPathIds.some(id => placeIds.has(id))) {
      return await notFound();
    }
  }
  const targetPerm = await tx.can(asker.user, "atom.get", targetMeta.id);
  const targetAlso = await also(targetMeta);
  const targetWithin =
    scope === undefined ||
    (await within(
      tx,
      scope,
      "atom.get",
      { id: targetMeta.id, parent_id: targetMeta.parent_id, system: targetMeta.system !== 0 },
      bound,
    ));
  if (!targetPerm || !targetAlso || !targetWithin) throw new AtomError("atom.not_found");

  // Ancestor check for place-scoped callers (matches `validateFolderTarget` in `find.ts`).
  if (placeIds !== undefined && !exact) {
    const start = targetPathIds.findIndex(id => placeIds.has(id));
    for (const ancId of targetPathIds.slice(start, -1)) {
      const anc = await tx.place(ancId);
      if (anc === null || !(await tx.can(asker.user, "atom.get", anc.id)) || !(await also(anc))) {
        throw new AtomError("atom.not_found");
      }
    }
  }

  // GR5: load `types` and `registry` roots once so `related` stops BFS at leaf entries.
  const leafRoots = op === "related" ? await tx.placesByUrn(["types", "registry"]) : new Map();
  const typesPath = leafRoots.get("types")?.path ?? null;
  const registryPath = leafRoots.get("registry")?.path ?? null;
  const isLeaf = (meta: PlaceMeta): boolean => {
    if (meta.type === "atom.type") return true;
    if (typesPath !== null && (meta.path === typesPath || meta.path.startsWith(`${typesPath}/`))) return true;
    if (registryPath !== null && (meta.path === registryPath || meta.path.startsWith(`${registryPath}/`))) return true;
    return false;
  };

  const closedBudget = drawLinkBudget(linkBounds.closedCap, linkBounds.closedFixed, asker.user, op, targetId);
  const closedSeen = new Set<Id>();
  const visCache = new Map<Id, PlaceMeta | null>();
  const placeNameCache = new Map<Id, string>([[targetMeta.id, targetMeta.name]]);

  visCache.set(targetMeta.id, targetMeta);
  const ancCache = new Map<Id, boolean>([[targetMeta.id, true]]);

  const ensureAncestorsReadable = async (ancIds: readonly Id[]): Promise<boolean> => {
    const missing: Id[] = [];
    const queued = new Set<Id>();
    for (const id of ancIds) {
      if (ancCache.has(id) || queued.has(id)) continue;
      queued.add(id);
      missing.push(id);
    }
    if (missing.length > 0) {
      const fetched = await tx.places(missing);
      const presentIds = [...fetched.keys()];
      const perms = presentIds.length > 0 ? await tx.canMany(asker.user, ["atom.get"], presentIds) : new Map<Id, Set<string>>();
      for (const id of missing) {
        const p = fetched.get(id);
        if (p === undefined) {
          ancCache.set(id, false);
          continue;
        }
        const ok =
          perms.get(id)?.has("atom.get") === true &&
          (await also(p)) &&
          (scope === undefined ||
            (await within(
              tx,
              scope,
              "atom.get",
              { id: p.id, parent_id: p.parent_id, system: p.system !== 0 },
              bound,
            )));
        ancCache.set(id, ok);
        if (ok) placeNameCache.set(id, p.name);
      }
    }
    for (const id of ancIds) {
      if (ancCache.get(id) !== true) return false;
    }
    return true;
  };

  const filterVisible = async (ids: readonly Id[]): Promise<{ visible: Map<Id, PlaceMeta>; closedHit: boolean }> => {
    const result = new Map<Id, PlaceMeta>();
    const unchecked: Id[] = [];
    const queued = new Set<Id>();
    for (const id of ids) {
      const cached = visCache.get(id);
      if (cached !== undefined) {
        if (cached !== null) result.set(id, cached);
      } else if (!queued.has(id)) {
        queued.add(id);
        unchecked.push(id);
      }
    }
    if (unchecked.length === 0) return { visible: result, closedHit: false };

    const metas = await tx.atomPlacesMeta(unchecked);
    const presentIds = [...metas.keys()];
    const perms = presentIds.length > 0 ? await tx.canMany(asker.user, ["atom.get"], presentIds) : new Map<Id, Set<string>>();

    // Batch-check ancestors from `start` down (SR12 / `sqlite.ts:215-268`) for candidates that pass self checks.
    const selfPassed: { meta: PlaceMeta; ancIds: Id[] }[] = [];
    const allAncIds: Id[] = [];
    let closedHit = false;
    for (const id of unchecked) {
      if (closedSeen.size >= closedBudget) {
        closedHit = true;
        break;
      }
      const meta = metas.get(id);
      if (meta === undefined) {
        visCache.set(id, null);
        closedSeen.add(id);
        continue;
      }
      const pathIds = meta.path.split(SEPARATOR);
      let start: number;
      if (placeIds !== undefined) {
        if (exact) {
          if (!placeIds.has(meta.id)) {
            visCache.set(id, null);
            closedSeen.add(id);
            continue;
          }
          start = pathIds.length - 1;
        } else {
          start = pathIds.findIndex(pid => placeIds.has(pid));
          if (start === -1) {
            visCache.set(id, null);
            closedSeen.add(id);
            continue;
          }
        }
      } else {
        start = own === undefined ? 0 : Math.max(0, pathIds.indexOf(own));
      }
      if (perms.get(id)?.has("atom.get") !== true || !(await also(meta))) {
        visCache.set(id, null);
        closedSeen.add(id);
        continue;
      }
      const withinOk =
        scope === undefined ||
        (await within(
          tx,
          scope,
          "atom.get",
          { id: meta.id, parent_id: meta.parent_id, system: meta.system !== 0 },
          bound,
        ));
      if (!withinOk) {
        visCache.set(id, null);
        closedSeen.add(id);
        continue;
      }
      const ancIds = pathIds.slice(start, -1);
      selfPassed.push({ meta, ancIds });
      for (const ancId of ancIds) allAncIds.push(ancId);
    }

    if (allAncIds.length > 0) await ensureAncestorsReadable(allAncIds);

    for (const { meta, ancIds } of selfPassed) {
      if (!ancIds.every(aid => ancCache.get(aid) === true)) {
        if (closedSeen.size >= closedBudget) {
          closedHit = true;
          break;
        }
        visCache.set(meta.id, null);
        closedSeen.add(meta.id);
        continue;
      }
      visCache.set(meta.id, meta);
      placeNameCache.set(meta.id, meta.name);
      result.set(meta.id, meta);
    }
    return { visible: result, closedHit };
  };

  const clipPath = (meta: PlaceMeta): Id[] => {
    const full = meta.path.split(SEPARATOR);
    if (placeIds !== undefined) {
      if (exact) return [meta.id];
      const first = full.findIndex(id => placeIds.has(id));
      return first === -1 || first === full.length - 1 ? [meta.id] : full.slice(first);
    }
    if (own !== undefined) {
      const at = full.indexOf(own);
      if (at !== -1) return full.slice(at);
    }
    return full;
  };

  const namesForPath = async (ids: readonly Id[], knownNames: Map<Id, string>): Promise<string[]> => {
    const missing: Id[] = [];
    const seenMissing = new Set<Id>();
    for (const id of ids) {
      if (!knownNames.has(id) && !placeNameCache.has(id) && !seenMissing.has(id)) {
        seenMissing.add(id);
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      const fetched = await tx.places(missing);
      for (const [id, p] of fetched) placeNameCache.set(id, p.name);
    }
    return ids.map(id => knownNames.get(id) ?? placeNameCache.get(id) ?? "");
  };

  return { target: targetMeta, closedBudget, closedSeen, filterVisible, clipPath, namesForPath, isLeaf };
}

/**
 * GR4: reads outgoing edges of `targetId`, returning `{ links: [{ key, id, name, path, kind }], more, catching_up? }`.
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
  for (let i = 0; i < targetIds.length; i += BACKLINK_KEYSET_PAGE) {
    if (ctx.closedSeen.size >= ctx.closedBudget) {
      hitBound = true;
      break;
    }
    const chunk = targetIds.slice(i, i + BACKLINK_KEYSET_PAGE);
    const { visible: vis, closedHit } = await ctx.filterVisible(chunk);
    for (const [id, meta] of vis) visibleMap.set(id, meta);
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && i + BACKLINK_KEYSET_PAGE < targetIds.length)) {
      hitBound = true;
      break;
    }
  }

  const collected: OutgoingLinkItem[] = [];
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
  const more = (opts.limit !== undefined && collected.length > opts.limit) || hitBound;
  return {
    links: cut,
    more,
    ...(catchingUp ? { catching_up: true as const } : {}),
  };
}

/**
 * GR4: reads incoming edges of `targetId` by merging per-kind index-only keyset streams over
 * `atom_edge_ix_to`, deduplicating `from_id` (`'link'` > `'ref'` > `'trigger'`), collecting up to
 * `linkBounds.visibleMax` visible distinct `from_id`s doc-free, sorting newest-first (`updated_at DESC, id ASC`),
 * and slicing to `limit`.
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

  interface KindStream {
    kind: EdgeKind;
    after: string;
    buf: Id[];
    pos: number;
    exhausted: boolean;
  }

  const streams: KindStream[] = kinds.map(kind => ({ kind, after: "", buf: [], pos: 0, exhausted: false }));
  const refill = async (s: KindStream): Promise<void> => {
    if (s.exhausted || s.pos < s.buf.length) return;
    const page = await tx.backlinkFromIdsPage(targetId, s.kind, s.after, BACKLINK_KEYSET_PAGE);
    if (page.length === 0) {
      s.exhausted = true;
      s.buf = [];
      s.pos = 0;
      return;
    }
    s.buf = page;
    s.pos = 0;
    s.after = page[page.length - 1]!;
    if (page.length < BACKLINK_KEYSET_PAGE) s.exhausted = true;
  };

  for (const s of streams) await refill(s);

  const visibleEntries: { meta: PlaceMeta; kind: EdgeKind }[] = [];
  const seenEmitted = new Set<Id>();
  let hitBound = false;

  const hasRemaining = () => streams.some(s => s.pos < s.buf.length || !s.exhausted);

  while (visibleEntries.length < linkBounds.visibleMax && ctx.closedSeen.size < ctx.closedBudget) {
    // Gather up to one batch of merged distinct `from_id`s in ascending code-point order.
    const batch: { id: Id; kind: EdgeKind }[] = [];
    while (batch.length < BACKLINK_KEYSET_PAGE) {
      let minId: string | null = null;
      for (const s of streams) {
        if (s.pos >= s.buf.length) await refill(s);
        if (s.pos < s.buf.length) {
          const id = s.buf[s.pos]!;
          if (minId === null || id < minId) minId = id;
        }
      }
      if (minId === null) break;
      let bestKind: EdgeKind | null = null;
      for (const s of streams) {
        if (s.pos < s.buf.length && s.buf[s.pos] === minId) {
          if (bestKind === null || KIND_RANK[s.kind] < KIND_RANK[bestKind]) bestKind = s.kind;
          s.pos++;
        }
      }
      if (!seenEmitted.has(minId) && bestKind !== null) {
        seenEmitted.add(minId);
        batch.push({ id: minId, kind: bestKind });
      }
    }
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
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && hasRemaining())) {
      hitBound = true;
      break;
    }
    if (visibleEntries.length >= linkBounds.visibleMax && hasRemaining()) {
      hitBound = true;
      break;
    }
  }

  if (!hitBound && hasRemaining()) {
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

/**
 * GR5, GR6: bounded 1–2 hop BFS over visible `'link'` and `'ref'` edges only (omits `'trigger'`
 * and sibling-only entries). Shows visible `atom.type` and `registry` entries as leaf neighbours
 * without ever expanding through them. Ranks 1-step before 2-step; within 2-step, sums
 * `1 / log2(visibleDegree + 1)` over strictly visible neighbours seen in each bridge's bounded read.
 */
export async function readRelated(
  tx: KernelReader,
  asker: Asker,
  targetId: Id,
  opts: { excludeSignIn: boolean; limit?: number },
): Promise<RelatedOutcome> {
  const ctx = await openVisibilityContext(tx, asker, targetId, "related", opts.excludeSignIn);
  const catchingUp = await isLinkSweepCatchingUp(tx);
  const limit = opts.limit ?? RELATED_LIMIT_DEFAULT;
  const visibleEdgeCap = linkBounds.seedEdgesMax;
  const bridgeRawCap = linkBounds.bridgeRawMax;
  let hitBound = false;

  interface InStream {
    kind: "link" | "ref";
    why: RelatedWhy;
    after: string;
    buf: Id[];
    pos: number;
    exhausted: boolean;
  }

  const openInStreams = (nodeId: Id): InStream[] => [
    { kind: "link", why: "linked from", after: "", buf: [], pos: 0, exhausted: false },
    { kind: "ref", why: "referenced by", after: "", buf: [], pos: 0, exhausted: false },
  ];

  const refillStream = async (nodeId: Id, s: InStream): Promise<void> => {
    if (s.exhausted || s.pos < s.buf.length) return;
    const page = await tx.backlinkFromIdsPage(nodeId, s.kind, s.after, BACKLINK_KEYSET_PAGE);
    if (page.length === 0) {
      s.exhausted = true;
      s.buf = [];
      s.pos = 0;
      return;
    }
    s.buf = page;
    s.pos = 0;
    s.after = page[page.length - 1]!;
    if (page.length < BACKLINK_KEYSET_PAGE) s.exhausted = true;
  };

  const nextMergedBatch = async (
    nodeId: Id,
    streams: InStream[],
    maxItems: number,
  ): Promise<{ items: { id: Id; why: RelatedWhy }[]; hasMore: boolean }> => {
    const out: { id: Id; why: RelatedWhy }[] = [];
    while (out.length < maxItems) {
      let minId: string | null = null;
      for (const s of streams) {
        if (s.pos >= s.buf.length) await refillStream(nodeId, s);
        if (s.pos < s.buf.length) {
          const id = s.buf[s.pos]!;
          if (minId === null || id < minId) minId = id;
        }
      }
      if (minId === null) break;
      let bestWhy: RelatedWhy | null = null;
      for (const s of streams) {
        if (s.pos < s.buf.length && s.buf[s.pos] === minId) {
          if (bestWhy === null || WHY_RANK[s.why] < WHY_RANK[bestWhy]) bestWhy = s.why;
          s.pos++;
        }
      }
      if (minId !== nodeId && bestWhy !== null) out.push({ id: minId, why: bestWhy });
    }
    const hasMore = streams.some(s => s.pos < s.buf.length || !s.exhausted);
    return { items: out, hasMore };
  };

  // Hop 1: collect ALL target outgoing edges (up to EDGE_CAP_PER_KIND per kind) and page ALL incoming
  // edges live (matching `readBacklinks`) up to `visibleMax` or the drawn closed budget before sorting.
  const hop1Map = new Map<Id, { meta: PlaceMeta; why: RelatedWhy }>();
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

  const outCap1 = EDGE_CAP_PER_KIND + 1;
  const outLink1 = await tx.edgesFromBounded(targetId, outCap1, ["link"]);
  const outRef1 = await tx.edgesFromBounded(targetId, outCap1, ["ref"]);
  if (outLink1.length >= outCap1 || outRef1.length >= outCap1) hitBound = true;

  const hop1Out = new Map<Id, RelatedWhy>();
  const addOut1 = (id: Id, why: RelatedWhy) => {
    if (id === targetId) return;
    const cur = hop1Out.get(id);
    if (cur === undefined || WHY_RANK[why] < WHY_RANK[cur]) hop1Out.set(id, why);
  };
  for (const r of outLink1) addOut1(r.to_id, "links to");
  for (const r of outRef1) addOut1(r.to_id, "references");

  const hop1OutIds = [...hop1Out.keys()];
  let hop1Stopped = false;
  for (let i = 0; i < hop1OutIds.length; i += BACKLINK_KEYSET_PAGE) {
    if (ctx.closedSeen.size >= ctx.closedBudget) {
      hitBound = true;
      hop1Stopped = true;
      break;
    }
    const chunk = hop1OutIds.slice(i, i + BACKLINK_KEYSET_PAGE);
    const { visible: vis, closedHit } = await ctx.filterVisible(chunk);
    for (const [id, meta] of vis) {
      if (!setHop1(id, meta, hop1Out.get(id)!)) {
        hop1Stopped = true;
        break;
      }
    }
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && i + BACKLINK_KEYSET_PAGE < hop1OutIds.length)) {
      hitBound = true;
      hop1Stopped = true;
      break;
    }
    if (hop1Stopped) break;
  }

  const hop1InStreams = openInStreams(targetId);
  for (const s of hop1InStreams) await refillStream(targetId, s);
  while (!hop1Stopped && hop1Map.size < linkBounds.visibleMax && ctx.closedSeen.size < ctx.closedBudget) {
    const { items: batch, hasMore } = await nextMergedBatch(targetId, hop1InStreams, BACKLINK_KEYSET_PAGE);
    if (batch.length === 0) break;
    const { visible: vis, closedHit } = await ctx.filterVisible(batch.map(b => b.id));
    for (const item of batch) {
      const meta = vis.get(item.id);
      if (meta === undefined) continue;
      if (!setHop1(item.id, meta, item.why)) {
        hop1Stopped = true;
        break;
      }
    }
    if (closedHit || (ctx.closedSeen.size >= ctx.closedBudget && hasMore)) {
      hitBound = true;
      hop1Stopped = true;
      break;
    }
    if (hop1Map.size >= linkBounds.visibleMax && hasMore) {
      hitBound = true;
      hop1Stopped = true;
      break;
    }
  }
  if (!hop1Stopped && hop1InStreams.some(s => s.pos < s.buf.length || !s.exhausted)) {
    hitBound = true;
  }

  const hop1Sorted = [...hop1Map.values()].sort(
    (a, b) =>
      (WHY_RANK[a.why] < 2 ? 0 : 1) - (WHY_RANK[b.why] < 2 ? 0 : 1) ||
      compareNewestThenId(a.meta, b.meta),
  );

  // Hop 2: expand up to `hop1SeedsMax` visible non-leaf hop-1 bridges.
  const nonLeafSeeds = hop1Sorted.filter(e => !ctx.isLeaf(e.meta));
  const seeds = nonLeafSeeds.slice(0, linkBounds.hop1SeedsMax);
  if (nonLeafSeeds.length > linkBounds.hop1SeedsMax) hitBound = true;

  interface Hop2Acc {
    meta: PlaceMeta;
    score: number;
    bestWeight: number;
    viaId: Id;
    viaName: string;
    viaWhy: RelatedWhy;
    why: RelatedWhy;
  }
  const hop2Map = new Map<Id, Hop2Acc>();
  let visibleCount = hop1Map.size;

  for (const seed of seeds) {
    if (ctx.closedSeen.size >= ctx.closedBudget || visibleCount >= linkBounds.visibleMax) {
      hitBound = true;
      break;
    }
    const bridgeId = seed.meta.id;
    const bridgeVisible = new Map<Id, { meta: PlaceMeta; why: RelatedWhy }>();
    const bridgeSeen = new Set<Id>();
    let bridgeRawChecked = 0;
    let bridgeTruncated = false;

    const recordBridgeVis = (id: Id, meta: PlaceMeta, why: RelatedWhy): boolean => {
      const cur = bridgeVisible.get(id);
      if (cur !== undefined) {
        if (WHY_RANK[why] < WHY_RANK[cur.why]) cur.why = why;
        return true;
      }
      if (bridgeVisible.size >= visibleEdgeCap) {
        bridgeTruncated = true;
        return false;
      }
      bridgeVisible.set(id, { meta, why });
      return true;
    };

    // Outgoing of bridge (bounded by `bridgeRawCap`).
    const bOutLink = await tx.edgesFromBounded(bridgeId, bridgeRawCap, ["link"]);
    const bOutRef = await tx.edgesFromBounded(bridgeId, bridgeRawCap, ["ref"]);
    if (bOutLink.length >= bridgeRawCap || bOutRef.length >= bridgeRawCap) bridgeTruncated = true;
    const bOut = new Map<Id, RelatedWhy>();
    const addBOut = (id: Id, why: RelatedWhy) => {
      if (id === bridgeId) return;
      const cur = bOut.get(id);
      if (cur === undefined || WHY_RANK[why] < WHY_RANK[cur]) bOut.set(id, why);
    };
    for (const r of bOutLink) addBOut(r.to_id, "links to");
    for (const r of bOutRef) addBOut(r.to_id, "references");

    const bOutEntries = [...bOut.entries()];
    let bridgeStopped = false;
    for (let i = 0; i < bOutEntries.length; i += BACKLINK_KEYSET_PAGE) {
      if (bridgeRawChecked >= bridgeRawCap || bridgeVisible.size >= visibleEdgeCap || ctx.closedSeen.size >= ctx.closedBudget) {
        bridgeTruncated = true;
        bridgeStopped = true;
        break;
      }
      const room = bridgeRawCap - bridgeRawChecked;
      const slice = bOutEntries.slice(i, i + Math.min(BACKLINK_KEYSET_PAGE, room));
      if (i + slice.length < bOutEntries.length && slice.length === room) bridgeTruncated = true;
      for (const [id] of slice) bridgeSeen.add(id);
      bridgeRawChecked += slice.length;
      const { visible: vis, closedHit } = await ctx.filterVisible(slice.map(([id]) => id));
      for (const [id, why] of slice) {
        const meta = vis.get(id);
        if (meta === undefined) continue;
        if (!recordBridgeVis(id, meta, why)) {
          bridgeStopped = true;
          break;
        }
      }
      if (closedHit) {
        hitBound = true;
        bridgeStopped = true;
        break;
      }
      if (bridgeStopped) break;
    }

    // Incoming of bridge (keyset paged, capped at `visibleEdgeCap` visible and `bridgeRawCap` raw distinct IDs).
    const bInStreams = openInStreams(bridgeId);
    for (const s of bInStreams) await refillStream(bridgeId, s);
    while (
      !bridgeStopped &&
      bridgeVisible.size < visibleEdgeCap &&
      bridgeRawChecked < bridgeRawCap &&
      ctx.closedSeen.size < ctx.closedBudget
    ) {
      const want = Math.min(BACKLINK_KEYSET_PAGE, bridgeRawCap - bridgeRawChecked);
      const { items: rawBatch, hasMore } = await nextMergedBatch(bridgeId, bInStreams, want);
      if (rawBatch.length === 0) break;
      const fresh = rawBatch.filter(item => !bridgeSeen.has(item.id));
      for (const item of fresh) bridgeSeen.add(item.id);
      bridgeRawChecked += fresh.length;
      if (fresh.length === 0) {
        if (!hasMore) break;
        continue;
      }
      const { visible: vis, closedHit } = await ctx.filterVisible(fresh.map(item => item.id));
      for (const item of fresh) {
        const meta = vis.get(item.id);
        if (meta === undefined) continue;
        if (!recordBridgeVis(item.id, meta, item.why)) {
          bridgeStopped = true;
          break;
        }
      }
      if (closedHit) {
        hitBound = true;
        bridgeStopped = true;
        break;
      }
      if ((bridgeVisible.size >= visibleEdgeCap || bridgeRawChecked >= bridgeRawCap) && hasMore) {
        bridgeTruncated = true;
        bridgeStopped = true;
        break;
      }
    }
    if (bInStreams.some(s => s.pos < s.buf.length || !s.exhausted)) bridgeTruncated = true;
    if (bridgeTruncated) hitBound = true;

    // Strictly visible distinct neighbour count within this bounded read (never raw SQL degree).
    const visibleDegree = Math.max(1, bridgeVisible.size);
    const bridgeWeight = 1 / Math.log2(visibleDegree + 1);

    for (const [candId, { meta, why: viaWhy }] of bridgeVisible) {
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

  const totalFound = hop1Sorted.length + hop2Sorted.length;
  const knownNames = new Map<Id, string>();
  for (const e of hop1Sorted.slice(0, limit)) knownNames.set(e.meta.id, e.meta.name);
  const rem = Math.max(0, limit - hop1Sorted.length);
  for (const e of hop2Sorted.slice(0, rem)) knownNames.set(e.meta.id, e.meta.name);

  const related: RelatedItem[] = [];
  for (const e of hop1Sorted.slice(0, limit)) {
    const path = ctx.clipPath(e.meta);
    const names = await ctx.namesForPath(path, knownNames);
    related.push({ id: e.meta.id, name: e.meta.name, path, names, why: e.why });
  }
  for (const e of hop2Sorted.slice(0, rem)) {
    const path = ctx.clipPath(e.meta);
    const names = await ctx.namesForPath(path, knownNames);
    related.push({
      id: e.meta.id,
      name: e.meta.name,
      path,
      names,
      why: e.why,
      via: { id: e.viaId, name: e.viaName, why: e.viaWhy },
    });
  }

  return {
    related,
    more: totalFound > limit || hitBound,
    ...(catchingUp ? { catching_up: true as const } : {}),
  };
}

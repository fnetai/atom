// GR4, GR5, GR8 (d5, Format 20): shared bounds, caller checks, target/under validation, batched
// live permission filtering (incl. ancestor checks from `start` down), `SR14`/`AG2` place clipping,
// and `drawLinkBudget` closed-answer accounting for links, backlinks, related atoms, and tags.

import { AtomError, type Id } from "../../../contract/model";
import type { EdgeKind } from "../../kernel/edges";
import { LIST_LOOK_AT_MOST, type KernelReader, type PlaceMeta } from "../../kernel/kernel";
import { SEPARATOR } from "../../kernel/rules";
import { drawLinkBudget } from "../../kernel/search-rank";
import { within, type Asker } from "../asker";
import { directoryOf } from "../directory";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { isPlaceScoped, placesOf } from "../places";
import { searchAlso } from "../search/predicate";

export const BACKLINKS_LIMIT_DEFAULT = 50;
export const BACKLINKS_LIMIT_MAX = 100;
export const RELATED_LIMIT_DEFAULT = 20;
export const RELATED_LIMIT_MAX = 50;
export const LINK_VISIBLE_MAX = 1_000;
export const RELATED_HOP1_SEEDS_MAX = 50;
export const RELATED_SEED_EDGES_MAX = 100;
export const RELATED_BRIDGE_RAW_MAX = 300;
export const LINK_KEYSET_PAGE = 100;
export const LINK_KEYSET_GROW_PAGE = 500;
export const TAG_SCAN_ROWS_MAX = 10_000;
export const TAG_FILTERED_OUT_MAX = 5_000;
export const TAG_RELATED_PER_TAG_MAX = 100;
export const TAG_RELATED_RAW_MAX = 300;

export const ALL_KINDS: readonly EdgeKind[] = ["link", "quote", "supersedes", "ref", "trigger"];
export const KIND_RANK: Record<EdgeKind, number> = { link: 0, quote: 1, supersedes: 2, ref: 3, trigger: 4 };

/** Live tunable bounds (tests may override temporarily via `withLinkBounds`). */
export const linkBounds: {
  closedCap: number;
  closedFixed: number | null;
  visibleMax: number;
  hop1SeedsMax: number;
  seedEdgesMax: number;
  bridgeRawMax: number;
  streamFirstPage: number;
  streamNextPage: number;
  tagScanRowsMax: number;
  tagFilteredOutMax: number;
  tagRelatedPerTagMax: number;
  tagRelatedRawMax: number;
} = {
  closedCap: LIST_LOOK_AT_MOST,
  closedFixed: null,
  visibleMax: LINK_VISIBLE_MAX,
  hop1SeedsMax: RELATED_HOP1_SEEDS_MAX,
  seedEdgesMax: RELATED_SEED_EDGES_MAX,
  bridgeRawMax: RELATED_BRIDGE_RAW_MAX,
  streamFirstPage: LINK_KEYSET_PAGE,
  streamNextPage: LINK_KEYSET_GROW_PAGE,
  tagScanRowsMax: TAG_SCAN_ROWS_MAX,
  tagFilteredOutMax: TAG_FILTERED_OUT_MAX,
  tagRelatedPerTagMax: TAG_RELATED_PER_TAG_MAX,
  tagRelatedRawMax: TAG_RELATED_RAW_MAX,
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

export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareNewestThenId(a: { updated_at: string; id: Id }, b: { updated_at: string; id: Id }): number {
  return (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) || compareCodePoints(a.id, b.id);
}

export interface CallerVisibility {
  user: Id;
  scope: Asker["scope"];
  own: Id | undefined;
  placeIds: ReadonlySet<Id> | undefined;
  exact: boolean;
  under: PlaceMeta | null;
  closedBudget: number;
  closedSeen: Set<Id>;
  filterVisible: (ids: readonly Id[]) => Promise<{ visible: Map<Id, PlaceMeta>; closedHit: boolean }>;
  clipPath: (meta: PlaceMeta) => Id[];
  namesForPath: (ids: readonly Id[], knownNames: Map<Id, string>) => Promise<string[]>;
  isLeaf: (meta: PlaceMeta) => boolean;
  validateAtom: (id: Id) => Promise<PlaceMeta>;
}

export interface VisibilityContext extends Omit<CallerVisibility, "validateAtom"> {
  target: PlaceMeta;
}

/**
 * GR4, GR5, GR8: prepares caller-scoped batched live permission filtering (`searchAlso` +
 * `canMany` + `within(scope)` + `SR14` place containment + ancestor checks), non-oracle `under`
 * validation, and a single `drawLinkBudget` closed counter shared across the entire request.
 */
export async function openCallerVisibility(
  tx: KernelReader,
  asker: Asker,
  opts: {
    op: "links" | "backlinks" | "related" | "tags" | "tag-notes";
    budgetKey: string;
    excludeSignIn: boolean;
    underId?: Id;
    needLeafRoots?: boolean;
  },
): Promise<CallerVisibility> {
  const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn: opts.excludeSignIn });
  const own = (await directoryOf(tx, asker.user))?.id;
  const scope = asker.scope;
  const bound = new Map<Id, boolean>();

  let placeIds: ReadonlySet<Id> | undefined;
  let exact = false;
  if (isPlaceScoped(asker)) {
    const signInId = opts.excludeSignIn ? ((await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null) : null;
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

  const validateAtom = async (atomId: Id): Promise<PlaceMeta> => {
    const meta = (await tx.atomPlacesMeta([atomId])).get(atomId);
    if (meta === undefined) return await notFound();
    const pathIds = meta.path.split(SEPARATOR);
    if (placeIds !== undefined) {
      if (exact) {
        if (!placeIds.has(meta.id)) return await notFound();
      } else if (!pathIds.some(id => placeIds.has(id))) {
        return await notFound();
      }
    }
    const perm = await tx.can(asker.user, "atom.get", meta.id);
    const alsoOk = await also(meta);
    const withinOk =
      scope === undefined ||
      (await within(
        tx,
        scope,
        "atom.get",
        { id: meta.id, parent_id: meta.parent_id, system: meta.system !== 0 },
        bound,
      ));
    if (!perm || !alsoOk || !withinOk) throw new AtomError("atom.not_found");

    // Ancestor check for place-scoped callers (matches `validateFolderTarget` in `find.ts` and `ensureAncestorsReadable`).
    if (placeIds !== undefined && !exact) {
      const start = pathIds.findIndex(id => placeIds.has(id));
      for (const ancId of pathIds.slice(start, -1)) {
        const anc = await tx.place(ancId);
        if (
          anc === null ||
          !(await tx.can(asker.user, "atom.get", anc.id)) ||
          !(await also(anc)) ||
          (scope !== undefined &&
            !(await within(
              tx,
              scope,
              "atom.get",
              { id: anc.id, parent_id: anc.parent_id, system: anc.system !== 0 },
              bound,
            )))
        ) {
          throw new AtomError("atom.not_found");
        }
      }
    }
    return meta;
  };

  const under = opts.underId !== undefined ? await validateAtom(opts.underId) : null;

  // GR5: load `types` and `registry` roots once so `related` stops BFS at leaf entries.
  const leafRoots = opts.needLeafRoots ? await tx.placesByUrn(["types", "registry"]) : new Map();
  const typesPath = leafRoots.get("types")?.path ?? null;
  const registryPath = leafRoots.get("registry")?.path ?? null;
  const isLeaf = (meta: PlaceMeta): boolean => {
    if (meta.type === "atom.type") return true;
    if (typesPath !== null && (meta.path === typesPath || meta.path.startsWith(`${typesPath}/`))) return true;
    if (registryPath !== null && (meta.path === registryPath || meta.path.startsWith(`${registryPath}/`))) return true;
    return false;
  };

  const closedBudget = drawLinkBudget(linkBounds.closedCap, linkBounds.closedFixed, asker.user, opts.op, opts.budgetKey);
  const closedSeen = new Set<Id>();
  const visCache = new Map<Id, PlaceMeta | null>();
  const placeNameCache = new Map<Id, string>();
  const ancCache = new Map<Id, boolean>();

  if (under !== null) {
    visCache.set(under.id, under);
    placeNameCache.set(under.id, under.name);
    ancCache.set(under.id, true);
  }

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

  return {
    user: asker.user,
    scope,
    own,
    placeIds,
    exact,
    under,
    closedBudget,
    closedSeen,
    filterVisible,
    clipPath,
    namesForPath,
    isLeaf,
    validateAtom,
  };
}

/**
 * Validates target `:id` with non-oracle `404 atom.not_found`, prepares batched live permission
 * filtering (`searchAlso` + `canMany` + `within(scope)` + `SR14` place containment), and returns
 * a single `drawLinkBudget` closed counter shared across the entire request.
 */
export async function openVisibilityContext(
  tx: KernelReader,
  asker: Asker,
  targetId: Id,
  op: "links" | "backlinks" | "related",
  excludeSignIn: boolean,
): Promise<VisibilityContext> {
  const base = await openCallerVisibility(tx, asker, {
    op,
    budgetKey: targetId,
    excludeSignIn,
    needLeafRoots: op === "related",
  });
  const target = await base.validateAtom(targetId);
  // `target` is already validated by `validateAtom`, so avoid re-checking it inside `filterVisible`.
  const origFilter = base.filterVisible;
  const filterVisible: VisibilityContext["filterVisible"] = async ids => {
    if (!ids.includes(target.id)) return await origFilter(ids);
    const others = ids.filter(id => id !== target.id);
    const res = others.length > 0 ? await origFilter(others) : { visible: new Map<Id, PlaceMeta>(), closedHit: false };
    res.visible.set(target.id, target);
    return res;
  };
  return {
    ...base,
    target,
    filterVisible,
  };
}

// SC8–SC11, SR1–SR3, SR6, SR7, SR11–SR17, CL4: PostgreSQL search orchestration (`findAs`),
// road choice, visibility checks, shared ranking budget, and Fast Path A.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { TransactionSQL } from "bun";
import { AtomError, PAGE_LIMIT, type Atom, type Found, type Id, type JsonObject, type SearchIn } from "../../../contract/model";
import { englishFormQueryPlan, pgTsFormsQueryOf, reduceSearchWords, type EnglishFormPlan } from "../english";
import {
  delKeysOfWord,
  fold,
  hasAccents,
  ID_NAMED_TYPES,
  isSeparatorOnly,
  NEAR_QUERY_MAX,
  NEAR_QUERY_MIN,
  normalizeNameSep,
  strip,
  WORD_BREAKS,
  wordsOf,
} from "../fold";
import type { FindFilters, FindPlace, FindRankBudget, Place, ScanPlacesOptions, ScanPlacesResult } from "../kernel";
import { below, SEPARATOR, text } from "../rules";
import {
  compareNameHits,
  compareTextHits,
  FIND_LIMIT,
  FIND_LIMIT_MOST,
  FIND_READS,
  FIND_TEXT_MOST,
  multiWordNearPlan,
  nameWordsPlan,
  nearPiecesOf,
  parseStrictIsoTimestamp,
  partialNeedOf,
  recordSearchWork,
  searchBounds,
  subtractPathSpans,
  type RankedTextBatch,
  type RankedTextPlace,
} from "../search-rank";
import { pgTsQueryOf, scoreTextMatch, SEARCH_WORDS_MAX, type SearchPath } from "../text";
import { pgIndexSql, runPgIndexRoad, type PgPlaceFilter, type PgSearchSource } from "./postgres-index";
import type { PgPartialRow, PgPlaceSeenRow } from "./postgres-partial";
import { buildPgPlacesQuerySql, CLOSED_FOLDER_SKIP_MOST, pgPlacesSql, runPgPlacesRoad, type PgSearchHit } from "./postgres-places";
import { searchPathsOfPg } from "./postgres-words";

export type { PgPlaceFilter, PgSearchSource };

/** Shared PostgreSQL search SQL builders used identically by `findAsPg` and `postgres.test.ts` plan checks. */
export const pgSearchSql = {
  ...pgPlacesSql,
  ...pgIndexSql,
};

export interface PgSearchHost<R extends PgPartialRow, Who> {
  listLookAtMost: number;
  whole: (value: unknown, unless: number, least: number, most: number, what: string) => number;
  askerPg: (pg: TransactionSQL, permission: string) => Promise<(place: Place) => Promise<Id | null>>;
  whoPg: (pg: TransactionSQL) => Promise<Who | null>;
  listsOfWho: (who: Who) => string;
  listsForMapPg: (pg: TransactionSQL, listsId: string, ids: readonly Id[]) => Promise<Map<Id, Id>>;
  governingPg: (pg: TransactionSQL, who: Who, path: string) => Promise<Id | null>;
  holdsPg: (pg: TransactionSQL, who: Who, list: Id, user: Id, permission_id: Id) => Promise<boolean | null>;
  listedPg: (pg: TransactionSQL) => Promise<readonly string[]>;
  placeByUrnRowPg: (pg: TransactionSQL, urn: string) => Promise<Place | null>;
  placeRowPg: (pg: TransactionSQL, id: Id) => Promise<Place | null>;
  placesPg: (pg: TransactionSQL, ids: readonly Id[]) => Promise<Map<Id, Place>>;
  placesOfChildrenPg: (pg: TransactionSQL, parent: Id | null, limit: number, after?: string, options?: { order?: "name" | "sort" }) => Promise<Place[]>;
  searchPathsOfPg: (pg: TransactionSQL, typeName: string) => Promise<SearchPath[]>;
  flushPendingTexts: (pg: TransactionSQL) => Promise<void>;
  scanPlacesAsPg: (pg: TransactionSQL, user_id: Id, root_id: Id | readonly Id[], options: ScanPlacesOptions) => Promise<ScanPlacesResult>;
  normalizePlace: (row: Place) => Place;
  normalizeRow: (row: R) => R;
  toAtom: (row: R) => Atom;
}

/** Runs PostgreSQL `findAs`: validates inputs, resolves scope/places/visibility, selects road, and dispatches. */
export async function findAsPg<R extends PgPartialRow, Who>(
  host: PgSearchHost<R, Who>,
  pg: TransactionSQL,
  user_id: Id,
  permission: string,
  sought: string,
  limit?: number,
  also?: (place: Place) => boolean | Promise<boolean>,
  from?: Id,
  within: SearchIn = "all",
  place?: FindPlace,
  filters?: FindFilters,
): Promise<Found> {
  const user = text(user_id, "user_id");
  if (typeof sought !== "string") throw new AtomError("input.invalid", "text: what is looked for");
  if (within !== "names" && within !== "text" && within !== "all") throw new AtomError("input.invalid", "in: names, text or all");
  const said = sought.trim();
  const length = [...said].length;
  if (length < 1 || length > FIND_TEXT_MOST) throw new AtomError("input.invalid", `text: 1 to ${FIND_TEXT_MOST} characters`);
  if (/[\u0000-\u001f\u007f]/.test(said)) throw new AtomError("input.invalid", "text: no control characters");
  const strippedQ = strip(said);
  const rawQWords = wordsOf(strippedQ);
  // SR7: drop English function words when any other word remains, then ignore words past SEARCH_WORDS_MAX.
  const { words: qWords, droppedFunctionWords } = reduceSearchWords(rawQWords, SEARCH_WORDS_MAX);
  const scoreRawQWords = droppedFunctionWords ? rawQWords : undefined;
  const most = host.whole(limit, FIND_LIMIT, 1, FIND_LIMIT_MOST, "limit");
  const own = from === undefined ? undefined : text(from, "from");
  let filterType: string | undefined;
  let filterUpdatedSince: string | undefined;
  if (filters !== undefined) {
    if (typeof filters !== "object" || filters === null) {
      throw new AtomError("input.invalid", "filters: an object");
    }
    if (filters.type !== undefined) {
      filterType = text(filters.type, "type");
      if (/[\u0000-\u001f\u007f]/.test(filterType)) {
        throw new AtomError("input.invalid", "type: no control characters");
      }
    }
    if (filters.updatedSince !== undefined) {
      if (typeof filters.updatedSince !== "string") {
        throw new AtomError("input.invalid", "updated_since: an ISO-8601 timestamp");
      }
      const parsed = parseStrictIsoTimestamp(filters.updatedSince);
      if (parsed === null) {
        throw new AtomError("input.invalid", "updated_since: a valid ISO-8601 timestamp with timezone");
      }
      filterUpdatedSince = parsed;
    }
  }
  const ask = await host.askerPg(pg, permission);
  const who = await host.whoPg(pg);
  if (!who) return { atoms: [], more: false };
  if (!said.isWellFormed()) return { atoms: [], more: false };
  if (filterType !== undefined && ID_NAMED_TYPES.has(filterType)) return { atoms: [], more: false };
  const hasFilters = filterType !== undefined || filterUpdatedSince !== undefined;
  const matchesFilters = (row: PgPlaceSeenRow): boolean =>
    (filterType === undefined || row.type === filterType) &&
    (filterUpdatedSince === undefined || row.updated_at >= filterUpdatedSince);
  const filteredOutMost = searchBounds.filteredOutMost;
  let filteredOut = 0;

  const listed = await host.listedPg(pg);
  const secretIds: Id[] = [];
  const secretCuts: [string, string][] = [];
  for (const folder of listed) {
    const sp = await host.placeByUrnRowPg(pg, folder);
    if (sp) {
      secretIds.push(sp.id);
      const sub = below(sp.path);
      secretCuts.push([sp.path, sp.path + "\u0001"], [sub.lower, sub.upper]);
    }
  }
  const secretIdSet = new Set(secretIds);
  const inSecretCut = (path: string): boolean => secretCuts.some(([lo, hi]) => path >= lo && path < hi);

  // SR14: resolve optional caller-bounded places (batched doc-free lookup, maximal unless `exact: true`).
  let boundPlaces: Place[] | null = null;
  let boundPlaceIds: ReadonlySet<Id> | null = null;
  const exactPlaces = place !== undefined && "places" in place && place.places !== undefined && place.exact === true;
  if (place !== undefined && "places" in place && place.places !== undefined) {
    const reqIds: Id[] = [];
    const seenReq = new Set<Id>();
    for (const rawId of place.places) {
      const cleanId = text(rawId, "places");
      if (seenReq.has(cleanId)) continue;
      seenReq.add(cleanId);
      reqIds.push(cleanId);
    }
    const loaded = await host.placesPg(pg, reqIds);
    const fetched: Place[] = [];
    for (const id of reqIds) {
      const foundPlace = loaded.get(id);
      if (foundPlace && !secretIdSet.has(foundPlace.id) && !inSecretCut(foundPlace.path)) {
        fetched.push(foundPlace);
      }
    }
    if (exactPlaces) {
      boundPlaces = fetched;
    } else {
      fetched.sort((a, b) => a.path.length - b.path.length);
      const kept: Place[] = [];
      for (const p of fetched) {
        if (!kept.some(k => p.path === k.path || p.path.startsWith(k.path + SEPARATOR))) {
          kept.push(p);
        }
      }
      boundPlaces = kept;
    }
    if (boundPlaces.length === 0) return { atoms: [], more: false };
    boundPlaceIds = new Set(boundPlaces.map(p => p.id));
  }

  // SR13: resolve optional candidate path scope (checked only on candidate rows, never ancestors).
  let scopeRange: { lower: string; upper: string; mode: "under" | "outside" } | null = null;
  if (place !== undefined) {
    if ("under" in place) {
      if (exactPlaces) return { atoms: [], more: false };
      const sp = await host.placeRowPg(pg, text(place.under, "under"));
      if (!sp) return { atoms: [], more: false };
      if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
        return { atoms: [], more: false };
      }
      const { lower, upper } = below(sp.path);
      scopeRange = { lower, upper, mode: "under" };
    } else if ("outside" in place) {
      const sp = await host.placeRowPg(pg, text(place.outside, "outside"));
      if (sp) {
        const { lower, upper } = below(sp.path);
        scopeRange = { lower, upper, mode: "outside" };
      }
    }
  }
  const matchesPlace = (path: string): boolean => {
    if (scopeRange === null) return true;
    const inside = path >= scopeRange.lower && path < scopeRange.upper;
    return scopeRange.mode === "under" ? inside : !inside;
  };

  // Inside a write transaction, flush pending text/body updates without clearing undo logs.
  await host.flushPendingTexts(pg);

  const may = new Map<Id, boolean>();
  let hiddenAsked = 0;
  const closedPermRanges: [string, string][] = [];
  let trackClosedRanges = false;
  let ownPathNow: string | null = null;
  const recordClosedFolder = (path: string): void => {
    if (!trackClosedRanges || closedPermRanges.length >= CLOSED_FOLDER_SKIP_MOST) return;
    const sub = below(path);
    const ranges: [string, string][] =
      ownPathNow !== null && ownPathNow >= sub.lower && ownPathNow < sub.upper
        ? subtractPathSpans(
            [[sub.lower, sub.upper]],
            [
              [ownPathNow, ownPathNow + "\u0001"],
              [below(ownPathNow).lower, below(ownPathNow).upper],
            ],
          )
        : [[sub.lower, sub.upper]];
    for (const [lo, hi] of ranges) {
      if (closedPermRanges.length >= CLOSED_FOLDER_SKIP_MOST) return;
      let covered = false;
      for (const [elo, ehi] of closedPermRanges) {
        if (lo >= elo && hi <= ehi) {
          covered = true;
          break;
        }
      }
      if (!covered) closedPermRanges.push([lo, hi]);
    }
  };
  const listByAtom = new Map<Id, Id | null>();
  const placeCache = new Map<Id, Place | null>();
  const holdsCache = new Map<string, boolean>();
  const prepareVisible = async (rows: readonly Place[]): Promise<void> => {
    const needLists = new Set<Id>();
    const needPlaces = new Set<Id>();
    for (const row of rows) {
      placeCache.set(row.id, row);
      const ids = row.path.split(SEPARATOR);
      const start =
        boundPlaceIds !== null
          ? exactPlaces
            ? boundPlaceIds.has(row.id)
              ? ids.length - 1
              : -1
            : ids.findIndex(id => boundPlaceIds.has(id))
          : own === undefined
            ? 0
            : Math.max(0, ids.indexOf(own));
      if (boundPlaceIds !== null && start === -1) continue;
      for (let i = start; i < ids.length; i++) {
        const seg = ids[i]!;
        if (!listByAtom.has(seg)) needLists.add(seg);
        if (i < ids.length - 1 && !may.has(seg) && !placeCache.has(seg)) needPlaces.add(seg);
      }
      // Also preload ancestors before `start` for governing-list inheritance.
      for (let i = 0; i < start; i++) {
        const seg = ids[i]!;
        if (!listByAtom.has(seg)) needLists.add(seg);
      }
    }
    if (needLists.size > 0) {
      const listIds = [...needLists];
      const foundLists = await host.listsForMapPg(pg, host.listsOfWho(who), listIds);
      for (const id of listIds) listByAtom.set(id, foundLists.get(id) ?? null);
    }
    if (needPlaces.size > 0) {
      const placeIds = [...needPlaces];
      const ancRows = await pg<Place[]>`
        SELECT id, parent_id, path, name, type, system
        FROM atom
        WHERE id = ANY(${pg.array(placeIds, "TEXT")})
      `;
      for (const id of placeIds) placeCache.set(id, null);
      for (const anc of ancRows) {
        const norm = host.normalizePlace(anc);
        placeCache.set(norm.id, norm);
      }
    }
  };
  const governingCached = async (path: string): Promise<Id | null> => {
    const ids = path.split(SEPARATOR);
    for (let i = ids.length - 1; i >= 0; i--) {
      const seg = ids[i]!;
      if (!listByAtom.has(seg)) return await host.governingPg(pg, who, path);
      const lid = listByAtom.get(seg);
      if (lid !== null && lid !== undefined) return lid;
    }
    return null;
  };
  const visible = async (p: Place): Promise<boolean> => {
    const known = may.get(p.id);
    if (known !== undefined) return known;
    placeCache.set(p.id, p);
    const ids = p.path.split(SEPARATOR);
    let start: number;
    if (boundPlaceIds !== null) {
      if (exactPlaces) {
        if (!boundPlaceIds.has(p.id)) {
          may.set(p.id, false);
          return false;
        }
        start = ids.length - 1;
      } else {
        start = ids.findIndex(id => boundPlaceIds.has(id));
        if (start === -1) {
          may.set(p.id, false);
          return false;
        }
      }
    } else {
      start = own === undefined ? 0 : Math.max(0, ids.indexOf(own));
    }
    let holds = true;
    for (let idx = start; idx < ids.length; idx++) {
      const id = ids[idx]!;
      let answer = may.get(id);
      if (answer === undefined) {
        let at: Place | null | undefined = id === p.id ? p : placeCache.get(id);
        if (at === undefined) {
          at = await host.placeRowPg(pg, id);
          placeCache.set(id, at);
        }
        const list = at ? await governingCached(at.path) : null;
        const permission_id = at ? await ask(at) : null;
        let ok = false;
        if (at !== null && list !== null && permission_id !== null) {
          const hKey = `${list}\0${permission_id}`;
          const cachedHold = holdsCache.get(hKey);
          if (cachedHold !== undefined) {
            ok = cachedHold;
          } else {
            ok = (await host.holdsPg(pg, who, list, user, permission_id)) === true;
            holdsCache.set(hKey, ok);
          }
        }
        if (ok && also !== undefined) {
          const extra = also(at!);
          ok = extra instanceof Promise ? await extra : extra;
        }
        answer = ok;
        if (!ok) hiddenAsked++;
        may.set(id, answer);
      }
      if (!answer) {
        if (id !== p.id) recordClosedFolder(ids.slice(0, idx + 1).join(SEPARATOR));
        holds = false;
        break;
      }
    }
    may.set(p.id, holds);
    return holds;
  };

  const compareNameTier = (a: PgPlaceSeenRow, b: PgPlaceSeenRow) => compareNameHits(a, b, own);
  const compareTextTier = (a: PgPlaceSeenRow, b: PgPlaceSeenRow) => compareTextHits(a, b, own);

  const accented = hasAccents(said);
  const qComp = accented ? fold(said) : strippedQ;
  const qCompLen = [...qComp].length;
  const qNameKey = isSeparatorOnly(qComp) ? qComp : normalizeNameSep(qComp);
  const qNameKeyLen = [...qNameKey].length;
  const nwPlan = within !== "text" ? nameWordsPlan(qComp, SEARCH_WORDS_MAX) : null;
  const nearEligible =
    within !== "text" &&
    qCompLen >= NEAR_QUERY_MIN &&
    qCompLen <= NEAR_QUERY_MAX &&
    ![...qComp].some(ch => WORD_BREAKS.has(ch));
  const multiNear = !nearEligible && within !== "text" ? multiWordNearPlan(strippedQ) : null;
  const formPlan = within !== "names" && qWords.length > 0 ? englishFormQueryPlan(said, qWords) : null;
  const uniqQWords = [...new Set(qWords)];
  const partialMode = filters?.partial ?? "auto";
  const needPartial = partialMode !== "never" && /\s/.test(said) ? partialNeedOf(uniqQWords.length) : null;
  const lastQIsPrefix = qWords.length > 0 && [...qWords[qWords.length - 1]!].length >= 3;

  const found: PgSearchHit[] = [];
  const taken = new Set<Id>();

  let readableTops: Place[] | null = null;
  if (boundPlaces !== null) {
    readableTops = boundPlaces;
  } else if (scopeRange === null || scopeRange.mode === "outside") {
    readableTops = [];
    let rAfter: string | undefined;
    let rootsChecked = 0;
    let rootsOverflow = false;
    for (;;) {
      const batch = await host.placesOfChildrenPg(pg, null, PAGE_LIMIT, rAfter, { order: "sort" });
      const checkable: Place[] = [];
      for (const rp of batch) {
        rAfter = rp.name;
        if (secretIdSet.has(rp.id)) continue;
        rootsChecked++;
        if (rootsChecked > host.listLookAtMost) {
          rootsOverflow = true;
          break;
        }
        checkable.push(rp);
      }
      if (checkable.length > 0) {
        await prepareVisible(checkable);
        for (const rp of checkable) {
          if (await visible(rp)) readableTops.push(rp);
        }
      }
      if (rootsOverflow || batch.length < PAGE_LIMIT) break;
    }
    if (rootsOverflow) {
      readableTops = null;
    } else {
      if (own !== undefined) {
        const ownPlace = await host.placeRowPg(pg, own);
        if (
          ownPlace &&
          !secretIdSet.has(ownPlace.id) &&
          !readableTops.some(rt => ownPlace.id === rt.id || ownPlace.path.startsWith(`${rt.path}${SEPARATOR}`)) &&
          (await visible(ownPlace))
        ) {
          readableTops.push(ownPlace);
        }
      }
      if (readableTops.length === 0) return { atoms: [], more: false };
    }
  }
  // Reset closed-root count before Fast Path A and the places/index split (SR11).
  hiddenAsked = 0;

  // SR16: caller-safe local text ranking budget (shared across both parts of `first_in`).
  const rankBudget: FindRankBudget = filters?.rankBudget ?? {
    docsLeft: searchBounds.rankDocsMost,
    bytesLeft: searchBounds.rankBytesMost,
  };
  const loadedRows = new Map<Id, R>();
  const pathsCache = new Map<string, SearchPath[]>();
  const searchPathsCached = async (typeName: string): Promise<SearchPath[]> => {
    let cached = pathsCache.get(typeName);
    if (cached === undefined) {
      cached = await searchPathsOfPg(pg, typeName);
      pathsCache.set(typeName, cached);
    }
    return cached;
  };
  const rankTextRows = async (
    rows: PgPlaceSeenRow[],
    activeFormPlan?: EnglishFormPlan | null,
    activeBudget: FindRankBudget = rankBudget,
  ): Promise<RankedTextBatch<PgPlaceSeenRow>> => {
    if (rows.length === 0 || activeBudget.docsLeft <= 0 || activeBudget.bytesLeft <= 0) {
      return { scored: [], unscored: rows };
    }
    const candCount = Math.min(rows.length, activeBudget.docsLeft);
    const cand = rows.slice(0, candCount);
    const byteRows = await pg<{ id: Id; bytes: number }[]>`
      SELECT id, octet_length(doc)::int AS bytes FROM atom WHERE id = ANY(${pg.array(cand.map(r => r.id), "TEXT")})
    `;
    recordSearchWork(byteRows.length);
    const bytesById = new Map<Id, number>();
    for (const br of byteRows) bytesById.set(br.id, Number(br.bytes));

    const toScore: PgPlaceSeenRow[] = [];
    let consumed = 0;
    for (const row of cand) {
      const bytes = bytesById.get(row.id);
      if (bytes === undefined) {
        consumed += 1;
        continue;
      }
      if (activeBudget.docsLeft <= 0 || bytes > activeBudget.bytesLeft) break;
      consumed += 1;
      toScore.push(row);
      activeBudget.docsLeft -= 1;
      activeBudget.bytesLeft -= bytes;
    }
    if (toScore.length === 0) return { scored: [], unscored: rows };

    const wholeRows = await pg<R[]>`
      SELECT * FROM atom WHERE id = ANY(${pg.array(toScore.map(r => r.id), "TEXT")})
    `;
    recordSearchWork(wholeRows.length);
    for (const wr of wholeRows) loadedRows.set(wr.id, host.normalizeRow(wr));

    const isForm = Boolean(activeFormPlan);
    const scored: Array<{ row: PgPlaceSeenRow } & RankedTextPlace> = [];
    for (const row of toScore) {
      const norm = loadedRows.get(row.id);
      if (!norm) continue;
      const parsed = JSON.parse(norm.doc) as JsonObject;
      const paths = await searchPathsCached(row.type);
      const { band, nameHits, tfScore } = scoreTextMatch(
        parsed,
        row.name,
        paths,
        qWords,
        row.type === "atom.file.markdown",
        activeFormPlan,
        scoreRawQWords,
      );
      scored.push({
        row,
        band,
        isForm,
        nameHits,
        tfScore,
        id: row.id,
        path: row.path,
        name: row.name,
        updated_at: row.updated_at,
      });
    }
    if (scored.length === 0) return { scored: [], unscored: rows };
    return { scored, unscored: rows.slice(consumed) };
  };
  // SR17: word-form matches may spend at most half of the remaining ranking budget (docs and bytes, rounded down).
  const rankFormRows = async (rows: PgPlaceSeenRow[]): Promise<RankedTextBatch<PgPlaceSeenRow>> => {
    const startDocs = Math.floor(rankBudget.docsLeft / 2);
    const startBytes = Math.floor(rankBudget.bytesLeft / 2);
    const formBudget: FindRankBudget = { docsLeft: startDocs, bytesLeft: startBytes };
    const batch = await rankTextRows(rows, formPlan, formBudget);
    rankBudget.docsLeft -= startDocs - formBudget.docsLeft;
    rankBudget.bytesLeft -= startBytes - formBudget.bytesLeft;
    return batch;
  };

  const normalizePlaceWithAt = (r: PgPlaceSeenRow): PgPlaceSeenRow => ({
    ...host.normalizePlace(r),
    updated_at: r.updated_at,
  });

  const shared = {
    pg,
    loadedRows,
    normalizeRow: host.normalizeRow,
    normalizePlaceWithAt,
    toAtom: host.toAtom,
    prepareVisible,
    visible,
    rankTextRows,
    rankFormRows,
    compareNameTier,
    compareTextTier,
    matchesFilters,
    hasFilters,
    listLookAtMost: host.listLookAtMost,
    filteredOutMost,
    getHiddenAsked: () => hiddenAsked,
    getFilteredOut: () => filteredOut,
    incFilteredOut: () => ++filteredOut,
    found,
    taken,
    rankBudget,
    within,
    own,
    most,
    strippedQ,
    accented,
    qComp,
    qWords,
    nwPlan,
    nearEligible,
    multiNear,
    formPlan,
  };

  const runPlaces = (
    kept: (Place & { updated_at?: string })[],
    partialPlacesScope?: { loArr: string[]; hiArr: string[]; outLo: string; outHi: string },
  ) =>
    runPgPlacesRoad(
      {
        ...shared,
        searchPathsCached,
        qCompLen,
        partialMode,
        needPartial,
        lastQIsPrefix,
      },
      kept,
      partialPlacesScope,
    );

  // SR11, SR12, SR14, CL4: road is chosen by the size of the asker's places (excluding secret folders)
  // and by whether the store has more than 2,000 roots: at most PLACES_MOST reads places via
  // LATERAL lookups; over that reads the indexes within a per-user, per-`in`, per-words budget near 90 %.
  const everywhere = boundPlaces === null && scopeRange?.mode !== "under" && readableTops === null;
  const rawSpans: [string, string][] =
    scopeRange !== null && scopeRange.mode === "under"
      ? [[scopeRange.lower, scopeRange.upper]]
      : exactPlaces
        ? (readableTops ?? []).map(t => [t.path, t.path + "\u0001"] as [string, string])
        : (readableTops ?? []).flatMap(t => {
            const sub = below(t.path);
            return [
              [t.path, t.path + "\u0001"],
              [sub.lower, sub.upper],
            ] as [string, string][];
          });
  const cuts =
    boundPlaces !== null && scopeRange?.mode === "outside"
      ? [...secretCuts, [scopeRange.lower, scopeRange.upper] as [string, string]]
      : secretCuts;
  const spans = everywhere ? [] : subtractPathSpans(rawSpans, cuts);
  if (!everywhere && spans.length === 0) return { atoms: [], more: false };

  const loArr = spans.map(s => s[0]);
  const hiArr = spans.map(s => s[1]);
  const rootNames = (readableTops ?? []).filter(t => !t.path.includes(SEPARATOR)).map(t => t.path);
  const ownTop =
    scopeRange !== null && scopeRange.mode === "under"
      ? undefined
      : (readableTops ?? []).find(t => t.path.includes(SEPARATOR));
  const ownRange = ownTop !== undefined ? below(ownTop.path) : null;
  const ownExact = ownTop?.path ?? "";
  const loBound = ownRange !== null ? ownRange.lower : scopeRange?.mode === "under" ? scopeRange.lower : "";
  const hiBound = ownRange !== null ? ownRange.upper : scopeRange?.mode === "under" ? scopeRange.upper : "";
  const outLo = scopeRange?.mode === "outside" ? scopeRange.lower : "";
  const outHi = scopeRange?.mode === "outside" ? scopeRange.upper : "";

  const placesCap = searchBounds.placesMost;
  const sizeQuery = everywhere ? null : pgSearchSql.countPlaces(loArr, hiArr, placesCap + 1);
  const size =
    sizeQuery === null
      ? Infinity
      : (((await pg.unsafe(sizeQuery.sql, sizeQuery.params)) as { n: number }[])[0]?.n ?? 0);
  if (!everywhere) recordSearchWork(size);
  if (!everywhere && size === 0) return { atoms: [], more: false };

  const nearPieces: readonly string[] | null = nearEligible
    ? nearPiecesOf(strippedQ)
    : multiNear !== null
      ? multiNear.pgPieces
      : null;
  const delKeys = nearEligible && nearPieces !== null ? delKeysOfWord(strippedQ) : multiNear !== null ? multiNear.delKeys : [];

  if (!everywhere && size <= placesCap) {
    const includeNames = within !== "text";
    const includeText = within !== "names" && qWords.length > 0;
    if (!includeNames && !includeText) return { atoms: [], more: false };
    await pg`SELECT set_config('jit', 'off', true)`;
    if (partialMode === "only") {
      return await runPlaces([], { loArr, hiArr, outLo, outHi });
    }
    const tsQuery = includeText ? pgTsQueryOf(qWords) : "";
    const tsFormsQuery = includeText && formPlan !== null ? pgTsFormsQueryOf(formPlan) : null;
    const { sql, params } = buildPgPlacesQuerySql({
      loArr,
      hiArr,
      outLo,
      outHi,
      includeNames,
      accented,
      qComp: qNameKey,
      sepOnly: isSeparatorOnly(qComp),
      nearPieces,
      wordsProbe: nwPlan?.probe ?? null,
      includeText,
      tsQuery,
      tsFormsQuery,
    });
    const rows = (await pg.unsafe(sql, params)) as PgPlaceSeenRow[];
    recordSearchWork(rows.length);
    return await runPlaces(rows.map(normalizePlaceWithAt).filter(x => !ID_NAMED_TYPES.has(x.type)), {
      loArr,
      hiArr,
      outLo,
      outHi,
    });
  }

  // Fast Path A: only reached when everywhere or size > PLACES_MOST (e.g. a large folder that
  // hides most atoms behind closed subfolders, leaving <= FIND_READS visible descendants).
  const ownAt = own === undefined || secretIdSet.has(own) ? null : await host.placeRowPg(pg, own);
  if (scopeRange !== null && scopeRange.mode === "under") {
    const underId = (place as { under: Id }).under;
    const includeOwn =
      boundPlaces === null &&
      ownAt !== null &&
      ownAt.path >= scopeRange.lower &&
      ownAt.path < scopeRange.upper &&
      (await visible(ownAt));
    const scanLimit = includeOwn ? FIND_READS + 2 : FIND_READS + 1;
    const scan = await host.scanPlacesAsPg(pg, user, includeOwn ? [ownAt.id, underId] : underId, {
      permission,
      limit: scanLimit,
      maxVisited: 4 * scanLimit,
      order: "path",
      ...(secretIds.length > 0 ? { excluding: secretIds } : {}),
    });
    const belowUnder = scan.places.filter(p => p.id !== underId && !ID_NAMED_TYPES.has(p.type));
    if (!scan.truncated && belowUnder.length <= FIND_READS) {
      const dedup: Place[] = [];
      const added = new Set<Id>();
      for (const p of belowUnder) {
        if (added.has(p.id)) continue;
        added.add(p.id);
        dedup.push(p);
      }
      return await runPlaces(dedup);
    }
  } else if (!exactPlaces && readableTops !== null && readableTops.length <= 64) {
    const scanTops =
      boundPlaces !== null
        ? scopeRange?.mode === "outside"
          ? readableTops.filter(t => matchesPlace(t.path))
          : readableTops
        : ownAt &&
            matchesPlace(ownAt.path) &&
            !readableTops.some(t => t.id === ownAt.id) &&
            (await visible(ownAt))
          ? [ownAt, ...readableTops]
          : readableTops;
    // Do NOT exclude `outside` itself from scanPlacesAs: `{ outside: target }` keeps `target`
    // and drops only strict descendants (enforced by `matchesPlace` below).
    const scan = await host.scanPlacesAsPg(
      pg,
      user,
      scanTops.map(p => p.id),
      {
        permission,
        limit: FIND_READS + 1,
        maxVisited: 4 * (FIND_READS + 1),
        order: "path",
        ...(secretIds.length > 0 ? { excluding: secretIds } : {}),
      },
    );
    if (!scan.truncated && scan.places.length <= FIND_READS) {
      const candidates = [...scanTops, ...scan.places].filter(raw => !ID_NAMED_TYPES.has(raw.type) && matchesPlace(raw.path));
      await prepareVisible(candidates);
      const kept: Place[] = [];
      const added = new Set<Id>();
      for (const raw of candidates) {
        if (added.has(raw.id)) continue;
        added.add(raw.id);
        if (await visible(raw)) kept.push(raw);
      }
      return await runPlaces(kept);
    }
  }

  // Partial-only pass never runs on the index road (SR6: places road only).
  if (partialMode === "only") return { atoms: [], more: false };

  trackClosedRanges = true;
  ownPathNow = boundPlaces !== null ? null : (ownAt?.path ?? null);

  return await runPgIndexRoad({
    ...shared,
    user,
    everywhere,
    rootNames,
    ownExact,
    loBound,
    hiBound,
    bySpans: boundPlaces !== null,
    loArr,
    hiArr,
    outLo,
    outHi,
    closedPermRanges,
    qNameKey,
    qNameKeyLen,
    delKeys,
  });
}

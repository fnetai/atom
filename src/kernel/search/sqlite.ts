// SC8–SC11, SR1–SR3, SR6, SR7, SR11–SR17: SQLite search orchestration (`findAs`), road choice,
// visibility checks, shared ranking budget, and Fast Path A.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { Database } from "bun:sqlite";
import { AtomError, PAGE_LIMIT, type Atom, type Found, type Id, type JsonObject, type SearchIn } from "../../../contract/model";
import { englishFormQueryPlan, reduceSearchWords, type EnglishFormPlan } from "../english";
import { fold, hasAccents, ID_NAMED_TYPES, isSeparatorOnly, NEAR_QUERY_MAX, NEAR_QUERY_MIN, normalizeNameSep, strip, WORD_BREAKS, wordsOf } from "../fold";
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
  parseStrictIsoTimestamp,
  partialNeedOf,
  recordSearchWork,
  searchBounds,
  subtractPathSpans,
  type RankedTextBatch,
  type RankedTextPlace,
} from "../search-rank";
import { sortKey } from "../../shared/sort-key";
import { scoreTextMatch, SEARCH_WORDS_MAX, type SearchPath } from "../text";
import { runSqliteIndexRoad, sqliteIndexSql, type SqliteSearchSource } from "./sqlite-index";
import type { SqlitePartialRow, SqlitePlaceSeenRow, SqliteQueryHandle, SqliteSqlParams } from "./sqlite-partial";
import { runSqlitePlacesRoad, sqlitePlacesSql, type SqliteSearchHit } from "./sqlite-places";

export type { SqliteSearchSource };

/** Shared SQLite search SQL builders used identically by the kernel and EXPLAIN QUERY PLAN tests. */
export const sqliteSearchSql = {
  ...sqlitePlacesSql,
  ...sqliteIndexSql,
};

export interface SqliteSearchHost<R extends SqlitePartialRow, Who> {
  db: Database;
  stmts: {
    docBytesByIds: string;
    atomsByIds: string;
    atomTextRowsByIds: string;
    findTextByRows: string;
    findTextByRowsUnordered: string;
  };
  listLookAtMost: number;
  roots: string;
  whole: (value: unknown, unless: number, least: number, most: number, what: string) => number;
  asker: (permission: string) => (place: Place) => Id | null;
  who: () => Who | null;
  governing: (who: Who, path: string) => Id | null;
  holds: (who: Who, list: Id, user: Id, permission_id: Id) => boolean | null;
  listsOfWho: (who: Who) => string;
  listsFor: (listsId: string, idsJson: string) => { name: string; id: Id }[];
  listed: () => readonly string[];
  placeByUrn: (urn: string) => Place | null;
  place: (id: Id) => Place | null;
  seen: (id: Id) => SqlitePlaceSeenRow | null;
  getRow: (id: Id) => R | undefined;
  toAtom: (row: R) => Atom;
  lookByOrder: (parent: string, key: string, cursor: string, limit: number) => (Place & { sort_key: string })[];
  lookByOrderFrom: (parent: string, cursor: string, computedKey: string, limit: number) => (Place & { sort_key: string })[];
  flushPendingTexts: () => void;
  searchPathsOf: (typeName: string) => SearchPath[];
  scanPlacesAs: (user_id: Id, root_id: Id | readonly Id[], options: ScanPlacesOptions) => ScanPlacesResult;
}

/** Runs SQLite `findAs`: validates inputs, resolves scope/places/visibility, selects road, and dispatches. */
export async function findAsSqlite<R extends SqlitePartialRow, Who>(
  host: SqliteSearchHost<R, Who>,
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
  // A control character is in no name a person types, and SQLite's full-text query ends at a NUL.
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
  const ask = host.asker(permission);
  const who = host.who();
  if (!who) return { atoms: [], more: false };
  // Lone UTF-16 surrogates match no valid UTF-8 atom name or text; avoid SQLite U+FFFD substitution.
  if (!said.isWellFormed()) return { atoms: [], more: false };
  if (filterType !== undefined && ID_NAMED_TYPES.has(filterType)) return { atoms: [], more: false };

  // Collect secret folders and their path spans before resolving caller places so excluded
  // folders are dropped from counts, reads, and caller-supplied places alike.
  const secretIds: Id[] = [];
  const secretCuts: [string, string][] = [];
  for (const urn of host.listed()) {
    const sp = host.placeByUrn(urn);
    if (sp) {
      secretIds.push(sp.id);
      const sub = below(sp.path);
      secretCuts.push([sp.path, sp.path + "\u0001"], [sub.lower, sub.upper]);
    }
  }
  const secretIdSet = new Set(secretIds);
  const inSecretCut = (path: string): boolean => secretCuts.some(([lo, hi]) => path >= lo && path < hi);

  // SR14: resolve optional caller-bounded places (maximal unless `exact: true`).
  let boundPlaces: Place[] | null = null;
  let boundPlaceIds: ReadonlySet<Id> | null = null;
  const exactPlaces = place !== undefined && "places" in place && place.places !== undefined && place.exact === true;
  if (place !== undefined && "places" in place && place.places !== undefined) {
    const seenReq = new Set<Id>();
    const fetched: Place[] = [];
    for (const rawId of place.places) {
      const cleanId = text(rawId, "places");
      if (seenReq.has(cleanId)) continue;
      seenReq.add(cleanId);
      const foundPlace = host.place(cleanId);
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
      const sp = host.place(text(place.under, "under"));
      if (!sp) return { atoms: [], more: false };
      if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
        return { atoms: [], more: false };
      }
      const { lower, upper } = below(sp.path);
      scopeRange = { lower, upper, mode: "under" };
    } else if ("outside" in place) {
      const sp = host.place(text(place.outside, "outside"));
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

  // Inside a transaction, what it wrote is in the full-text tables before they are read. The
  // marks stay: a part that is undone takes these rows with it, and they are written again at the end.
  host.flushPendingTexts();

  const may = new Map<Id, boolean>();
  const rootListCache = new Map<Id, Id | null>();
  let hiddenAsked = 0;
  const visible = async (p: Place): Promise<boolean> => {
    const known = may.get(p.id);
    if (known !== undefined) return known;
    // The atom and every atom above it: each asked once in a search; for place-scoped callers,
    // from the highest bound place down; otherwise in the user's own directory, from that directory down.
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
    for (const id of ids.slice(start)) {
      let answer = may.get(id);
      if (answer === undefined) {
        const at = id === p.id ? p : host.place(id);
        const list = at
          ? !at.path.includes(SEPARATOR) && rootListCache.has(at.id)
            ? rootListCache.get(at.id)!
            : host.governing(who, at.path)
          : null;
        const permission_id = at ? ask(at) : null;
        let ok =
          at !== null &&
          at !== undefined &&
          list !== null &&
          permission_id !== null &&
          host.holds(who, list, user, permission_id) === true;
        if (ok && also !== undefined) {
          const extra = also(at!);
          ok = extra instanceof Promise ? await extra : extra;
        }
        answer = ok;
        if (!ok) hiddenAsked++;
        may.set(id, answer);
      }
      if (!answer) {
        holds = false;
        break;
      }
    }
    may.set(p.id, holds);
    return holds;
  };

  const compareNameTier = (a: SqlitePlaceSeenRow, b: SqlitePlaceSeenRow) => compareNameHits(a, b, own);
  const compareTextTier = (a: SqlitePlaceSeenRow, b: SqlitePlaceSeenRow) => compareTextHits(a, b, own);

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

  const found: SqliteSearchHit[] = [];
  const taken = new Set<Id>();

  let readableTops: Place[] | null = null;
  if (boundPlaces !== null) {
    readableTops = boundPlaces;
  } else if (scopeRange === null || scopeRange.mode === "outside") {
    readableTops = [];
    let rCursor = "";
    let rKey: string | null = "";
    let rootsChecked = 0;
    let rootsOverflow = false;
    for (;;) {
      const batch: (Place & { sort_key: string })[] =
        rKey === null
          ? host.lookByOrderFrom(host.roots, rCursor, sortKey(rCursor), PAGE_LIMIT)
          : host.lookByOrder(host.roots, rKey, rCursor, PAGE_LIMIT);
      const checkable: Place[] = [];
      for (const raw of batch) {
        const { sort_key: rowKey, ...rp } = raw;
        rCursor = rp.name;
        rKey = rowKey;
        if (secretIdSet.has(rp.id)) continue;
        rootsChecked++;
        if (rootsChecked > host.listLookAtMost) {
          rootsOverflow = true;
          break;
        }
        checkable.push(rp);
      }
      if (checkable.length > 0) {
        const batchIds = checkable.map(p => p.id);
        const ownLists = new Map(host.listsFor(host.listsOfWho(who), JSON.stringify(batchIds)).map(f => [f.name, f.id]));
        for (const id of batchIds) rootListCache.set(id, ownLists.get(id) ?? null);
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
        const ownPlace = host.place(own);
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

  type CountRow = { n: number };
  const prepare = <T>(sql: string): SqliteQueryHandle<T> => {
    const stmt = host.db.query(sql) as unknown as {
      get: (params: SqliteSqlParams) => T | null;
      all: (params: SqliteSqlParams) => T[];
    };
    return {
      get: (params: SqliteSqlParams) => {
        const row = stmt.get(params);
        recordSearchWork(row === null ? 0 : 1);
        return row;
      },
      getCount: (params: SqliteSqlParams) => {
        const row = stmt.get(params) as unknown as CountRow | null;
        const n = row?.n ?? 0;
        recordSearchWork(n);
        return n;
      },
      all: (params: SqliteSqlParams) => {
        const rows = stmt.all(params);
        recordSearchWork(rows.length);
        return rows;
      },
    };
  };

  const hasFilters = filterType !== undefined || filterUpdatedSince !== undefined;
  const matchesFilters = (row: SqlitePlaceSeenRow): boolean =>
    (filterType === undefined || row.type === filterType) &&
    (filterUpdatedSince === undefined || row.updated_at >= filterUpdatedSince);
  const filteredOutMost = searchBounds.filteredOutMost;
  let filteredOut = 0;

  // SR16: caller-safe local text ranking budget (shared across both parts of `first_in`).
  const rankBudget: FindRankBudget = filters?.rankBudget ?? {
    docsLeft: searchBounds.rankDocsMost,
    bytesLeft: searchBounds.rankBytesMost,
  };
  const loadedRows = new Map<Id, R>();
  const pathsCache = new Map<string, SearchPath[]>();
  const searchPathsCached = (typeName: string): SearchPath[] => {
    let cached = pathsCache.get(typeName);
    if (cached === undefined) {
      cached = host.searchPathsOf(typeName);
      pathsCache.set(typeName, cached);
    }
    return cached;
  };
  const rankTextRows = (
    rows: SqlitePlaceSeenRow[],
    activeFormPlan?: EnglishFormPlan | null,
    activeBudget: FindRankBudget = rankBudget,
  ): RankedTextBatch<SqlitePlaceSeenRow> => {
    if (rows.length === 0 || activeBudget.docsLeft <= 0 || activeBudget.bytesLeft <= 0) {
      return { scored: [], unscored: rows };
    }
    const candCount = Math.min(rows.length, activeBudget.docsLeft);
    const cand = rows.slice(0, candCount);
    const byteRows = prepare<{ id: Id; bytes: number }>(host.stmts.docBytesByIds).all({
      $ids: JSON.stringify(cand.map(r => r.id)),
    });
    const bytesById = new Map<Id, number>();
    for (const br of byteRows) bytesById.set(br.id, br.bytes);

    const isForm = Boolean(activeFormPlan);
    const scored: Array<{ row: SqlitePlaceSeenRow } & RankedTextPlace> = [];
    let consumed = 0;
    for (const row of cand) {
      const bytes = bytesById.get(row.id);
      if (bytes === undefined) {
        consumed += 1;
        continue;
      }
      if (activeBudget.docsLeft <= 0 || bytes > activeBudget.bytesLeft) break;
      consumed += 1;
      const rawRow = host.getRow(row.id);
      if (!rawRow) continue;
      loadedRows.set(row.id, rawRow);
      activeBudget.docsLeft -= 1;
      activeBudget.bytesLeft -= bytes;
      const parsed = JSON.parse(rawRow.doc) as JsonObject;
      const { band, nameHits, tfScore } = scoreTextMatch(
        parsed,
        row.name,
        searchPathsCached(row.type),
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
  const rankFormRows = (rows: SqlitePlaceSeenRow[]): RankedTextBatch<SqlitePlaceSeenRow> => {
    const startDocs = Math.floor(rankBudget.docsLeft / 2);
    const startBytes = Math.floor(rankBudget.bytesLeft / 2);
    const formBudget: FindRankBudget = { docsLeft: startDocs, bytesLeft: startBytes };
    const batch = rankTextRows(rows, formPlan, formBudget);
    rankBudget.docsLeft -= startDocs - formBudget.docsLeft;
    rankBudget.bytesLeft -= startBytes - formBudget.bytesLeft;
    return batch;
  };

  const shared = {
    prepare,
    getRow: host.getRow,
    loadedRows,
    toAtom: host.toAtom,
    rankTextRows,
    rankFormRows,
    compareNameTier,
    compareTextTier,
    visible,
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

  const runPlaces = (candidates: SqlitePlaceSeenRow[]) =>
    runSqlitePlacesRoad(
      {
        ...shared,
        stmts: host.stmts,
        searchPathsCached,
        qCompLen,
        partialMode,
        needPartial,
        lastQIsPrefix,
      },
      candidates,
    );

  // SR11, SR12, SR14: road is chosen by the size of the asker's places (excluding secret folders) and
  // by whether the store has more than 2,000 roots: at most PLACES_MOST reads the places directly;
  // over that reads the indexes within a per-user, per-`in`, per-words budget near 90 % of MATCHES_MOST (or ROOTS_MATCHES_MOST).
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

  const ownTop =
    scopeRange !== null && scopeRange.mode === "under"
      ? undefined
      : (readableTops ?? []).find(t => t.path.includes(SEPARATOR));
  const ownRange = ownTop !== undefined ? below(ownTop.path) : null;
  const at: Record<string, string> = {
    $spans: JSON.stringify(spans),
    $roots: JSON.stringify((readableTops ?? []).filter(t => !t.path.includes(SEPARATOR)).map(t => t.path)),
    $ownExact: ownTop?.path ?? "",
    $lo: ownRange !== null ? ownRange.lower : scopeRange?.mode === "under" ? scopeRange.lower : "",
    $hi: ownRange !== null ? ownRange.upper : scopeRange?.mode === "under" ? scopeRange.upper : "",
    $outLo: scopeRange?.mode === "outside" ? scopeRange.lower : "",
    $outHi: scopeRange?.mode === "outside" ? scopeRange.upper : "",
  };

  const placesCap = searchBounds.placesMost;
  const size = everywhere
    ? Infinity
    : prepare<CountRow>(sqliteSearchSql.countPlaces()).getCount({ $spans: at.$spans!, $n: placesCap + 1 });
  if (!everywhere && size === 0) return { atoms: [], more: false };

  // SR12, SR15: `type` and `updated_since` run after `visible()` on every road so closed atoms
  // count toward `LIST_LOOK_AT_MOST` before filtering and filters leak no hidden metadata.
  if (!everywhere && size <= placesCap) {
    const all = prepare<SqlitePlaceSeenRow>(sqliteSearchSql.scanPlaces()).all({
      $spans: at.$spans!,
      $outLo: at.$outLo!,
      $outHi: at.$outHi!,
    });
    return await runPlaces(all.filter(x => !ID_NAMED_TYPES.has(x.type)));
  }

  // Fast Path A: only reached when everywhere or size > PLACES_MOST (e.g. a large folder that
  // hides most atoms behind closed subfolders, leaving <= FIND_READS visible descendants).
  const ownAt = own === undefined || secretIdSet.has(own) ? null : host.place(own);
  if (scopeRange !== null && scopeRange.mode === "under") {
    const underId = (place as { under: Id }).under;
    const includeOwn =
      boundPlaces === null &&
      ownAt !== null &&
      ownAt !== undefined &&
      ownAt.path >= scopeRange.lower &&
      ownAt.path < scopeRange.upper &&
      (await visible(ownAt));
    const scanLimit = includeOwn ? FIND_READS + 2 : FIND_READS + 1;
    const scan = host.scanPlacesAs(user, includeOwn ? [ownAt.id, underId] : underId, {
      permission,
      limit: scanLimit,
      maxVisited: 4 * scanLimit,
      order: "path",
      ...(secretIds.length > 0 ? { excluding: secretIds } : {}),
    });
    const belowUnder = scan.places.filter(raw => raw.id !== underId && !ID_NAMED_TYPES.has(raw.type));
    if (!scan.truncated && belowUnder.length <= FIND_READS) {
      const candidates: SqlitePlaceSeenRow[] = [];
      const added = new Set<Id>();
      for (const raw of belowUnder) {
        if (added.has(raw.id)) continue;
        added.add(raw.id);
        const row = host.seen(raw.id);
        if (row) candidates.push(row);
      }
      return await runPlaces(candidates);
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
    const scan = host.scanPlacesAs(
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
      const candidates: SqlitePlaceSeenRow[] = [];
      const added = new Set<Id>();
      for (const raw of [...scanTops, ...scan.places]) {
        if (added.has(raw.id) || ID_NAMED_TYPES.has(raw.type) || !matchesPlace(raw.path)) continue;
        added.add(raw.id);
        const row = host.seen(raw.id);
        if (row && (await visible(row))) candidates.push(row);
      }
      return await runPlaces(candidates);
    }
  }

  // Partial-only pass never runs on the index road (SR6: places road only).
  if (partialMode === "only") return { atoms: [], more: false };

  return await runSqliteIndexRoad({
    ...shared,
    user,
    everywhere,
    bySpans: boundPlaces !== null,
    at,
    qNameKey,
    qNameKeyLen,
  });
}

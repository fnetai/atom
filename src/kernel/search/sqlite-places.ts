// SR11, SR12, SR13, SR16, SR17: SQLite places-road SQL builders and exact/form/near candidate scoring.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { Atom, Found, FoundAtom, FoundHow, Id, MatchRange, SearchIn } from "../../../contract/model";
import { ftsFormsQueryOf, type EnglishFormPlan } from "../english";
import {
  fold,
  isSeparatorOnly,
  NEAR_QUERY_MAX,
  NEAR_QUERY_MIN,
  normalizeNameSep,
  strip,
} from "../fold";
import type { FindRankBudget, Place } from "../kernel";
import {
  classifyNameKey,
  matchInName,
  matchNameWordsInName,
  matchNearInName,
  matchNearMultiWordInName,
  mergeRankedTextBatches,
  NAME_TIERS,
  nameWordsMatchKey,
  nearMultiWordIn,
  nearWordIn,
  type MultiWordNearPlan,
  type NameTier,
  type NameWordsPlan,
  type RankedTextBatch,
} from "../search-rank";
import { ftsQueryOfWords, type SearchPath } from "../text";
import {
  runSqlitePartialFallback,
  type SqlitePartialRow,
  type SqlitePlaceSeenRow,
  type SqlitePlaceText,
  type SqliteQueryHandle,
  type SqliteTextRowHit,
  type SqliteTextRowMap,
} from "./sqlite-partial";

export const SQLITE_SEARCH_COLS = "a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at";
export const SQLITE_SEARCH_OUT = "not (a.path >= $outLo and a.path < $outHi)";
export const SQLITE_SEARCH_SPAN = "json_each($spans) p cross join atom a on a.path >= p.value->>0 and a.path < p.value->>1";

/** Shared SQLite places-road SQL builders used identically by the kernel and EXPLAIN QUERY PLAN tests. */
export const sqlitePlacesSql = {
  countPlaces: () =>
    "select count(*) as n from (select 1 from json_each($spans) p cross join atom a indexed by atom_ix_path on a.path >= p.value->>0 and a.path < p.value->>1 limit $n)",
  scanPlaces: () => `select ${SQLITE_SEARCH_COLS} from ${SQLITE_SEARCH_SPAN} where ${SQLITE_SEARCH_OUT}`,
};

export interface SqliteSearchHit {
  place: SqlitePlaceSeenRow;
  found: FoundHow;
  tier?: NameTier;
  matched?: MatchRange[];
}

export interface SqlitePlacesRoadDeps<R extends SqlitePartialRow> {
  prepare: <T>(sql: string) => SqliteQueryHandle<T>;
  stmts: {
    atomTextRowsByIds: string;
    findTextByRows: string;
    findTextByRowsUnordered: string;
    docBytesByIds: string;
    atomsByIds: string;
  };
  getRow: (id: Id) => R | undefined;
  loadedRows: Map<Id, R>;
  toAtom: (row: R) => Atom;
  searchPathsCached: (typeName: string) => SearchPath[];
  rankTextRows: (rows: SqlitePlaceSeenRow[], activeFormPlan?: EnglishFormPlan | null, activeBudget?: FindRankBudget) => RankedTextBatch<SqlitePlaceSeenRow>;
  rankFormRows: (rows: SqlitePlaceSeenRow[]) => RankedTextBatch<SqlitePlaceSeenRow>;
  compareNameTier: (a: SqlitePlaceSeenRow, b: SqlitePlaceSeenRow) => number;
  compareTextTier: (a: SqlitePlaceSeenRow, b: SqlitePlaceSeenRow) => number;
  visible: (place: Place) => Promise<boolean>;
  matchesFilters: (row: SqlitePlaceSeenRow) => boolean;
  hasFilters: boolean;
  listLookAtMost: number;
  filteredOutMost: number;
  getHiddenAsked: () => number;
  getFilteredOut: () => number;
  incFilteredOut: () => number;
  found: SqliteSearchHit[];
  taken: Set<Id>;
  rankBudget: FindRankBudget;
  within: SearchIn;
  own: Id | undefined;
  most: number;
  strippedQ: string;
  accented: boolean;
  qComp: string;
  qCompLen: number;
  qWords: readonly string[];
  nwPlan: NameWordsPlan | null;
  nearEligible: boolean;
  multiNear: MultiWordNearPlan | null;
  formPlan: EnglishFormPlan | null;
  partialMode: "auto" | "never" | "only";
  needPartial: number | null;
  lastQIsPrefix: boolean;
}

/** Scores places-road candidates across name tiers, exact text, near names, English word forms, and partial fallback. */
export async function runSqlitePlacesRoad<R extends SqlitePartialRow>(
  deps: SqlitePlacesRoadDeps<R>,
  candidates: SqlitePlaceSeenRow[],
): Promise<Found> {
  const {
    prepare,
    stmts,
    getRow,
    loadedRows,
    toAtom,
    rankTextRows,
    rankFormRows,
    compareNameTier,
    compareTextTier,
    visible,
    matchesFilters,
    hasFilters,
    listLookAtMost,
    filteredOutMost,
    found,
    taken,
    rankBudget,
    within,
    own,
    most,
    strippedQ,
    accented,
    qComp,
    qCompLen,
    qWords,
    nwPlan,
    nearEligible,
    multiNear,
    formPlan,
    partialMode,
    needPartial,
  } = deps;

  const byId = new Map<Id, SqlitePlaceSeenRow>();
  const idxById = new Map<Id, number>();
  for (let i = 0; i < candidates.length; i++) {
    const row = candidates[i]!;
    byId.set(row.id, row);
    idxById.set(row.id, i);
  }
  const sepOnly = isSeparatorOnly(qComp);
  const normTarget = sepOnly ? qComp : normalizeNameSep(qComp);
  const normTargetLen = sepOnly ? qCompLen : [...normTarget].length;
  const strippedByIdx = new Array<string | undefined>(candidates.length);
  let cachedPlaceText: SqlitePlaceText | null | undefined;
  const loadPlaceText = (ids: readonly string[]) => {
    if (cachedPlaceText !== undefined) return cachedPlaceText;
    if (ids.length === 0) {
      cachedPlaceText = null;
      return null;
    }
    const placeRows = prepare<SqliteTextRowMap>(stmts.atomTextRowsByIds).all({ $ids: JSON.stringify(ids) });
    if (placeRows.length === 0) {
      cachedPlaceText = null;
      return null;
    }
    const rowToId = new Map<number, string>();
    const rowNums: number[] = [];
    const textIdSet = new Set<string>();
    for (const pr of placeRows) {
      rowToId.set(pr.row, pr.id);
      rowNums.push(pr.row);
      textIdSet.add(pr.id);
    }
    cachedPlaceText = { rowToId, rowNums, rowNumsJson: JSON.stringify(rowNums), textIdSet };
    return cachedPlaceText;
  };

  if (partialMode !== "only" && within !== "text") {
    const buckets: Record<NameTier, SqlitePlaceSeenRow[]> = {
      equal: [],
      begins: [],
      word: [],
      holds: [],
      words: [],
    };
    for (let i = 0; i < candidates.length; i++) {
      const row = candidates[i]!;
      let rawKey: string;
      if (!accented) {
        const s = strip(row.name);
        strippedByIdx[i] = s;
        rawKey = s;
      } else {
        rawKey = fold(row.name);
      }
      const tier = classifyNameKey(rawKey, sepOnly, normTarget, normTargetLen);
      if (tier !== null) buckets[tier].push(row);
      else if (nwPlan !== null && nameWordsMatchKey(rawKey, nwPlan)) buckets.words.push(row);
    }
    for (const tier of NAME_TIERS) {
      const bucket = buckets[tier];
      if (bucket.length === 0) continue;
      bucket.sort(compareNameTier);
      for (const row of bucket) {
        if (taken.has(row.id)) continue;
        if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
        taken.add(row.id);
        if (await visible(row)) {
          if (matchesFilters(row)) {
            found.push({ place: row, found: "name", tier });
            if (found.length > most) break;
          } else if (hasFilters && deps.incFilteredOut() >= filteredOutMost) {
            break;
          }
        }
      }
      if (found.length > most || deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
    }
  }

  if (partialMode !== "only" && within !== "names" && qWords.length > 0 && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost) {
    const textIds = candidates.filter(r => !taken.has(r.id)).map(r => r.id);
    if (textIds.length > 0) {
      // SR13: always read the asker's text rows first before matching words in FTS5.
      const placeText = loadPlaceText(candidates.map(r => r.id));
      if (placeText !== null) {
        const { rowToId, rowNums, rowNumsJson } = placeText;
        const read = prepare<SqliteTextRowHit>(stmts.findTextByRows).all({
          $rows: rowNumsJson,
          $q: ftsQueryOfWords(qWords),
          $n: rowNums.length,
        });
        const these: SqlitePlaceSeenRow[] = [];
        for (const { row: rowNum } of read) {
          const id = rowToId.get(rowNum);
          if (id === undefined || taken.has(id)) continue;
          const row = byId.get(id);
          if (row) these.push(row);
        }
        const exactIds = new Set(these.map(r => r.id));
        these.sort(compareTextTier);
        const needText = most + 1 - found.length;
        const textCollectCap = found.length >= most ? needText : Math.max(needText, rankBudget.docsLeft);
        const textVisible: SqlitePlaceSeenRow[] = [];
        for (const row of these) {
          taken.add(row.id);
          if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
          if (await visible(row)) {
            if (matchesFilters(row)) textVisible.push(row);
            else if (hasFilters && deps.incFilteredOut() >= filteredOutMost) break;
          }
          if (textVisible.length >= textCollectCap) break;
        }
        const runNearPlaces = async (): Promise<void> => {
          if (!((nearEligible || multiNear !== null) && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost)) return;
          const qNearChars = nearEligible ? [...strippedQ] : [];
          if (multiNear === null && (qNearChars.length < NEAR_QUERY_MIN || qNearChars.length > NEAR_QUERY_MAX)) return;
          const nearList: SqlitePlaceSeenRow[] = [];
          for (let i = 0; i < candidates.length; i++) {
            const row = candidates[i]!;
            if (taken.has(row.id)) continue;
            if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
            const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
            const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
            if (!ok) continue;
            taken.add(row.id);
            nearList.push(row);
          }
          nearList.sort(compareNameTier);
          for (const place of nearList) {
            if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
            if (await visible(place)) {
              if (matchesFilters(place)) found.push({ place, found: "near" });
              else if (hasFilters && deps.incFilteredOut() >= filteredOutMost) break;
            }
            if (found.length > most) break;
          }
        };
        const collectFormsPlaces = async (): Promise<SqlitePlaceSeenRow[]> => {
          if (!(formPlan !== null && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost)) {
            return [];
          }
          const remRowNums = rowNums.filter(rn => {
            const id = rowToId.get(rn)!;
            return !taken.has(id) && !exactIds.has(id);
          });
          if (remRowNums.length === 0) return [];
          const formRead = prepare<SqliteTextRowHit>(stmts.findTextByRows).all({
            $rows: JSON.stringify(remRowNums),
            $q: ftsFormsQueryOf(formPlan),
            $n: remRowNums.length,
          });
          const formHits: SqlitePlaceSeenRow[] = [];
          for (const { row: rowNum } of formRead) {
            const id = rowToId.get(rowNum);
            if (id === undefined || taken.has(id) || exactIds.has(id)) continue;
            const row = byId.get(id);
            if (row) formHits.push(row);
          }
          formHits.sort(compareTextTier);
          const needForms = most + 1 - found.length;
          const formCollectCap = found.length >= most ? needForms : Math.max(needForms, Math.floor(rankBudget.docsLeft / 2));
          const formVisible: SqlitePlaceSeenRow[] = [];
          for (const row of formHits) {
            taken.add(row.id);
            if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
            if (await visible(row)) {
              if (matchesFilters(row)) formVisible.push(row);
              else if (hasFilters && deps.incFilteredOut() >= filteredOutMost) break;
            }
            if (formVisible.length >= formCollectCap) break;
          }
          return formVisible;
        };
        // SR6 (SR2, SR16, SR17): when a further visible exact text matched, order exact and word-form
        // hits together by band (exact before form in the same band), then near names; otherwise near names before word forms.
        if (textVisible.length === 0) {
          await runNearPlaces();
          const formVisible = await collectFormsPlaces();
          if (formVisible.length > 0) {
            const orderedForms =
              found.length >= most
                ? formVisible
                : mergeRankedTextBatches({ scored: [], unscored: [] }, rankFormRows(formVisible), own);
            for (const row of orderedForms) {
              found.push({ place: row, found: "text", matched: [] });
            }
          }
        } else if (found.length >= most) {
          for (const row of textVisible) {
            found.push({ place: row, found: "text", matched: [] });
          }
        } else {
          const exactBatch = rankTextRows(textVisible);
          const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
          const formVisible = skipForms ? [] : await collectFormsPlaces();
          const formsBatch: RankedTextBatch<SqlitePlaceSeenRow> =
            formVisible.length > 0 ? rankFormRows(formVisible) : { scored: [], unscored: [] };
          for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
            found.push({ place: row, found: "text", matched: [] });
          }
          await runNearPlaces();
        }
      }
    }
  }

  if (partialMode !== "only" && (nearEligible || multiNear !== null) && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost) {
    const qNearChars = nearEligible ? [...strippedQ] : [];
    if (multiNear !== null || (qNearChars.length >= NEAR_QUERY_MIN && qNearChars.length <= NEAR_QUERY_MAX)) {
      const these: SqlitePlaceSeenRow[] = [];
      for (let i = 0; i < candidates.length; i++) {
        const row = candidates[i]!;
        if (taken.has(row.id)) continue;
        if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
        const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
        const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
        if (!ok) continue;
        taken.add(row.id);
        these.push(row);
      }
      these.sort(compareNameTier);
      for (const place of these) {
        if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
        if (await visible(place)) {
          if (matchesFilters(place)) found.push({ place, found: "near" });
          else if (hasFilters && deps.incFilteredOut() >= filteredOutMost) break;
        }
        if (found.length > most) break;
      }
    }
  }

  // SR6, SR7, SC7: zero-hit partial fallback (`N >= 3`, `need = max(2, ceil(N / 2))`) on the places road only, inside the remaining shared budget.
  if (partialMode !== "never" && found.length === 0 && needPartial !== null && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost) {
    const fallback = await runSqlitePartialFallback(
      {
        prepare,
        stmts,
        getRow,
        loadedRows,
        toAtom,
        searchPathsCached: deps.searchPathsCached,
        loadPlaceText,
        visible,
        matchesFilters,
        hasFilters,
        listLookAtMost,
        filteredOutMost,
        getHiddenAsked: deps.getHiddenAsked,
        getFilteredOut: deps.getFilteredOut,
        incFilteredOut: deps.incFilteredOut,
        taken,
        rankBudget,
        within,
        own,
        most,
        qWords,
        needPartial,
        lastQIsPrefix: deps.lastQIsPrefix,
        formPlan,
      },
      candidates,
      idxById,
    );
    if (fallback !== null) return fallback;
  }

  const qNearChars = nearEligible ? [...strippedQ] : [];
  const atoms: FoundAtom[] = found.slice(0, most).map(hit => ({
    ...toAtom(loadedRows.get(hit.place.id) ?? getRow(hit.place.id)!),
    found: hit.found,
    matched:
      hit.found === "name"
        ? hit.tier === "words"
          ? matchNameWordsInName(hit.place.name, nwPlan!, accented)
          : matchInName(hit.place.name, qComp, !accented, hit.tier!)
        : hit.found === "near"
          ? multiNear !== null
            ? matchNearMultiWordInName(hit.place.name, multiNear)
            : matchNearInName(hit.place.name, qNearChars)
          : (hit.matched ?? []),
  }));
  return { atoms, more: found.length > most || deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost };
}

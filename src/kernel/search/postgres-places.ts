// SR11, SR12, SR13, SR16, SR17, CL4: PostgreSQL places-road SQL builders and exact/form/near candidate scoring.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { TransactionSQL } from "bun";
import type { Atom, Found, FoundAtom, FoundHow, Id, MatchRange, SearchIn } from "../../../contract/model";
import { pgTsFormsQueryOf, type EnglishFormPlan } from "../english";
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
  recordSearchWork,
  type MultiWordNearPlan,
  type NameTier,
  type NameWordsPlan,
  type RankedTextBatch,
} from "../search-rank";
import { pgTsQueryOf, type SearchPath } from "../text";
import {
  buildPgPartialPlacesQuerySql,
  runPgPartialFallback,
  type PgPartialRow,
  type PgPlaceSeenRow,
} from "./postgres-partial";

/** CL4: maximum number of closed folder subtrees remembered to skip on the PG index road. */
export const CLOSED_FOLDER_SKIP_MOST = 64;

/** Builds the parameterized PG places-road SQL using `LATERAL` lookups on `name_text` and `atom_text` (SR11, CL4). */
export function buildPgPlacesQuerySql(opts: {
  loArr: readonly string[];
  hiArr: readonly string[];
  outLo: string;
  outHi: string;
  includeNames: boolean;
  accented: boolean;
  qComp: string;
  sepOnly?: boolean;
  nearPieces?: readonly string[] | null;
  wordsProbe?: string | null;
  includeText: boolean;
  tsQuery: string;
  tsFormsQuery?: string | null;
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [opts.loArr, opts.hiArr];
  let outClause = "";
  if (opts.outLo !== "") {
    params.push(opts.outLo, opts.outHi);
    outClause = `\n          AND NOT (a.path COLLATE "C" >= $${params.length - 1} AND a.path COLLATE "C" < $${params.length})`;
  }
  const branches: string[] = [];
  if (opts.includeNames) {
    if (opts.sepOnly) {
      params.push(opts.qComp);
      branches.push(`SELECT p.id FROM places p WHERE strpos(p.name, $${params.length}) > 0`);
    } else {
      const col = opts.accented ? "name" : "plain";
      const checks: string[] = [];
      if (opts.nearPieces && opts.nearPieces.length > 0) {
        if (opts.accented) {
          params.push(opts.qComp);
          checks.push(`strpos(n.name, $${params.length}) > 0`);
        }
        for (const piece of opts.nearPieces) {
          params.push(piece);
          checks.push(`strpos(n.plain, $${params.length}) > 0`);
        }
      } else {
        params.push(opts.qComp);
        checks.push(`strpos(n.${col}, $${params.length}) > 0`);
      }
      if (opts.wordsProbe) {
        params.push(opts.wordsProbe);
        checks.push(`strpos(n.${col}, $${params.length}) > 0`);
      }
      branches.push(
        `SELECT p.id FROM places p CROSS JOIN LATERAL (SELECT 1 FROM name_text n WHERE n.id = p.id AND (${checks.join(" OR ")}) LIMIT 1) h`,
      );
    }
  }
  if (opts.includeText) {
    const query = opts.tsFormsQuery || opts.tsQuery;
    params.push(query);
    branches.push(
      `SELECT p.id FROM places p CROSS JOIN LATERAL (SELECT 1 FROM atom_text t WHERE t.id = p.id AND t.tsv @@ $${params.length}::tsquery LIMIT 1) h`,
    );
  }
  const sql = `
    WITH places AS MATERIALIZED (
      SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
      FROM unnest($1::text[], $2::text[]) p(lo, hi)
      CROSS JOIN LATERAL (
        SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
        FROM atom a
        WHERE a.path COLLATE "C" >= p.lo AND a.path COLLATE "C" < p.hi${outClause}
      ) a
    ),
    hit_ids AS (${branches.join(" UNION ")})
    SELECT p.* FROM places p JOIN hit_ids h ON h.id = p.id
  `;
  return { sql, params };
}

/** Shared PostgreSQL places-road SQL builders used identically by `findAsPg` and `postgres.test.ts` plan checks. */
export const pgPlacesSql = {
  countPlaces: (loArr: readonly string[], hiArr: readonly string[], limit: number): { sql: string; params: unknown[] } => ({
    sql: `SELECT count(*)::int AS n FROM (
      SELECT 1 FROM unnest($1::text[], $2::text[]) p(lo, hi)
      JOIN atom a ON a.path COLLATE "C" >= p.lo AND a.path COLLATE "C" < p.hi
      LIMIT $3
    ) s`,
    params: [loArr, hiArr, limit],
  }),
  places: buildPgPlacesQuerySql,
  partialPlaces: buildPgPartialPlacesQuerySql,
};

export interface PgSearchHit {
  place: PgPlaceSeenRow;
  found: FoundHow;
  tier?: NameTier;
  matched?: MatchRange[];
}

export interface PgPlacesRoadDeps<R extends PgPartialRow> {
  pg: TransactionSQL;
  loadedRows: Map<Id, R>;
  normalizeRow: (row: R) => R;
  normalizePlaceWithAt: (row: PgPlaceSeenRow) => PgPlaceSeenRow;
  toAtom: (row: R) => Atom;
  searchPathsCached: (typeName: string) => Promise<SearchPath[]>;
  prepareVisible: (rows: readonly Place[]) => Promise<void>;
  visible: (place: Place) => Promise<boolean>;
  rankTextRows: (rows: PgPlaceSeenRow[], activeFormPlan?: EnglishFormPlan | null, activeBudget?: FindRankBudget) => Promise<RankedTextBatch<PgPlaceSeenRow>>;
  rankFormRows: (rows: PgPlaceSeenRow[]) => Promise<RankedTextBatch<PgPlaceSeenRow>>;
  compareNameTier: (a: PgPlaceSeenRow, b: PgPlaceSeenRow) => number;
  compareTextTier: (a: PgPlaceSeenRow, b: PgPlaceSeenRow) => number;
  matchesFilters: (row: PgPlaceSeenRow) => boolean;
  hasFilters: boolean;
  listLookAtMost: number;
  filteredOutMost: number;
  getHiddenAsked: () => number;
  getFilteredOut: () => number;
  incFilteredOut: () => void;
  found: PgSearchHit[];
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

const VISIBLE_SLICE = 64;

/** Scores PostgreSQL places-road candidates across name tiers, exact text, near names, word forms, and partial fallback. */
export async function runPgPlacesRoad<R extends PgPartialRow>(
  deps: PgPlacesRoadDeps<R>,
  kept: (Place & { updated_at?: string })[],
  partialPlacesScope?: { loArr: string[]; hiArr: string[]; outLo: string; outHi: string },
): Promise<Found> {
  const {
    pg,
    loadedRows,
    normalizeRow,
    normalizePlaceWithAt,
    toAtom,
    prepareVisible,
    visible,
    rankTextRows,
    rankFormRows,
    compareNameTier,
    compareTextTier,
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

  const missingUpdated = kept.filter(p => p.updated_at === undefined).map(p => p.id);
  const updatedMap = new Map<Id, string>();
  if (missingUpdated.length > 0) {
    const rows = await pg<{ id: Id; updated_at: string }[]>`
      SELECT id, updated_at FROM atom WHERE id = ANY(${pg.array(missingUpdated, "TEXT")})
    `;
    for (const r of rows) updatedMap.set(r.id, r.updated_at);
  }

  const candidates: PgPlaceSeenRow[] = [];
  const byId = new Map<Id, PgPlaceSeenRow>();
  for (const p of kept) {
    const updated_at = p.updated_at ?? updatedMap.get(p.id);
    if (updated_at === undefined) continue;
    const row: PgPlaceSeenRow = { ...p, updated_at };
    candidates.push(row);
    byId.set(row.id, row);
  }

  const checkSorted = async <T>(
    items: readonly T[],
    placeOf: (item: T) => PgPlaceSeenRow,
    onVisible: (item: T) => void,
    stopWhen: () => boolean = () => found.length > most,
  ): Promise<void> => {
    let visSlice = VISIBLE_SLICE;
    for (let i = 0; i < items.length; ) {
      if (stopWhen() || deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
      const slice = items.slice(i, i + visSlice);
      i += slice.length;
      const need: PgPlaceSeenRow[] = [];
      for (const item of slice) {
        const p = placeOf(item);
        if (!taken.has(p.id)) need.push(p);
      }
      if (need.length > 0) await prepareVisible(need);
      for (const item of slice) {
        if (stopWhen() || deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
        const p = placeOf(item);
        if (taken.has(p.id)) continue;
        taken.add(p.id);
        if (await visible(p)) onVisible(item);
      }
      if (hasFilters && visSlice < 512) visSlice = Math.min(512, visSlice * 2);
    }
  };

  const pushIfMatch = (row: PgPlaceSeenRow, entry: PgSearchHit): void => {
    if (matchesFilters(row)) found.push(entry);
    else if (hasFilters) deps.incFilteredOut();
  };

  const sepOnly = isSeparatorOnly(qComp);
  const normTarget = sepOnly ? qComp : normalizeNameSep(qComp);
  const normTargetLen = sepOnly ? qCompLen : [...normTarget].length;
  const strippedByIdx = new Array<string | undefined>(candidates.length);

  if (partialMode !== "only" && within !== "text") {
    const buckets: Record<NameTier, PgPlaceSeenRow[]> = {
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
      await checkSorted(bucket, row => row, row => pushIfMatch(row, { place: row, found: "name", tier }));
      if (found.length > most || deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost) break;
    }
  }

  if (partialMode !== "only" && within !== "names" && qWords.length > 0 && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost) {
    const textIds = candidates.filter(r => !taken.has(r.id)).map(r => r.id);
    if (textIds.length > 0) {
      const tsQuery = pgTsQueryOf(qWords);
      const read = await pg<{ id: string }[]>`
        SELECT id FROM atom_text
        WHERE id = ANY(${pg.array(textIds, "TEXT")})
          AND tsv @@ ${tsQuery}::tsquery
        ORDER BY seq DESC
        LIMIT ${textIds.length}
      `;
      recordSearchWork(read.length);
      const these: PgPlaceSeenRow[] = [];
      for (const { id } of read) {
        if (taken.has(id)) continue;
        const row = byId.get(id);
        if (row) these.push(row);
      }
      const exactIds = new Set(these.map(r => r.id));
      these.sort(compareTextTier);
      const needText = most + 1 - found.length;
      const textCollectCap = found.length >= most ? needText : Math.max(needText, rankBudget.docsLeft);
      const textVisible: PgPlaceSeenRow[] = [];
      await checkSorted(
        these,
        row => row,
        row => {
          if (matchesFilters(row)) textVisible.push(row);
          else if (hasFilters) deps.incFilteredOut();
        },
        () => textVisible.length >= textCollectCap,
      );
      const runNearPlaces = async (): Promise<void> => {
        if (!((nearEligible || multiNear !== null) && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost)) return;
        const qNearChars = nearEligible ? [...strippedQ] : [];
        if (multiNear === null && (qNearChars.length < NEAR_QUERY_MIN || qNearChars.length > NEAR_QUERY_MAX)) return;
        const nearList: PgPlaceSeenRow[] = [];
        for (let i = 0; i < candidates.length; i++) {
          const row = candidates[i]!;
          if (taken.has(row.id)) continue;
          const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
          const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
          if (!ok) continue;
          nearList.push(row);
        }
        nearList.sort(compareNameTier);
        await checkSorted(nearList, row => row, row => pushIfMatch(row, { place: row, found: "near" }));
      };
      const collectFormsPlaces = async (): Promise<PgPlaceSeenRow[]> => {
        if (!(formPlan !== null && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost)) {
          return [];
        }
        const remTextIds = textIds.filter(id => !taken.has(id) && !exactIds.has(id));
        if (remTextIds.length === 0) return [];
        const tsFormsQuery = pgTsFormsQueryOf(formPlan);
        const formRead = await pg<{ id: string }[]>`
          SELECT id FROM atom_text
          WHERE id = ANY(${pg.array(remTextIds, "TEXT")})
            AND tsv @@ ${tsFormsQuery}::tsquery
          ORDER BY seq DESC
          LIMIT ${remTextIds.length}
        `;
        recordSearchWork(formRead.length);
        const formHits: PgPlaceSeenRow[] = [];
        for (const { id } of formRead) {
          if (taken.has(id) || exactIds.has(id)) continue;
          const row = byId.get(id);
          if (row) formHits.push(row);
        }
        formHits.sort(compareTextTier);
        const needForms = most + 1 - found.length;
        const formCollectCap = found.length >= most ? needForms : Math.max(needForms, Math.floor(rankBudget.docsLeft / 2));
        const formVisible: PgPlaceSeenRow[] = [];
        await checkSorted(
          formHits,
          row => row,
          row => {
            if (matchesFilters(row)) formVisible.push(row);
            else if (hasFilters) deps.incFilteredOut();
          },
          () => formVisible.length >= formCollectCap,
        );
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
              : mergeRankedTextBatches({ scored: [], unscored: [] }, await rankFormRows(formVisible), own);
          for (const row of orderedForms) {
            found.push({ place: row, found: "text", matched: [] });
          }
        }
      } else if (found.length >= most) {
        for (const row of textVisible) {
          found.push({ place: row, found: "text", matched: [] });
        }
      } else {
        const exactBatch = await rankTextRows(textVisible);
        const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
        const formVisible = skipForms ? [] : await collectFormsPlaces();
        const formsBatch: RankedTextBatch<PgPlaceSeenRow> =
          formVisible.length > 0 ? await rankFormRows(formVisible) : { scored: [], unscored: [] };
        for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
          found.push({ place: row, found: "text", matched: [] });
        }
        await runNearPlaces();
      }
    }
  }

  if (partialMode !== "only" && (nearEligible || multiNear !== null) && found.length <= most && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost) {
    const qNearChars = nearEligible ? [...strippedQ] : [];
    if (multiNear !== null || (qNearChars.length >= NEAR_QUERY_MIN && qNearChars.length <= NEAR_QUERY_MAX)) {
      const these: PgPlaceSeenRow[] = [];
      for (let i = 0; i < candidates.length; i++) {
        const row = candidates[i]!;
        if (taken.has(row.id)) continue;
        const plain = strippedByIdx[i] ?? (strippedByIdx[i] = strip(row.name));
        const ok = multiNear !== null ? nearMultiWordIn(plain, multiNear) : nearWordIn(plain, qNearChars);
        if (!ok) continue;
        these.push(row);
      }
      these.sort(compareNameTier);
      await checkSorted(these, row => row, row => pushIfMatch(row, { place: row, found: "near" }));
    }
  }

  // SR6, SR7, SC7: zero-hit partial fallback (`N >= 3`, `need = max(2, ceil(N / 2))`) on the places road only, inside the remaining shared budget.
  if (partialMode !== "never" && found.length === 0 && needPartial !== null && deps.getHiddenAsked() < listLookAtMost && deps.getFilteredOut() < filteredOutMost) {
    const fallback = await runPgPartialFallback(
      {
        pg,
        loadedRows,
        normalizeRow,
        normalizePlaceWithAt,
        toAtom,
        searchPathsCached: deps.searchPathsCached,
        checkSorted,
        matchesFilters,
        hasFilters,
        listLookAtMost,
        filteredOutMost,
        getHiddenAsked: deps.getHiddenAsked,
        getFilteredOut: deps.getFilteredOut,
        incFilteredOut: deps.incFilteredOut,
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
      byId,
      partialPlacesScope,
    );
    if (fallback !== null) return fallback;
  }

  const picked = found.slice(0, most);
  const qNearChars = nearEligible ? [...strippedQ] : [];
  const atoms: FoundAtom[] = [];
  if (picked.length > 0) {
    const missingIds = picked.map(h => h.place.id).filter(id => !loadedRows.has(id));
    if (missingIds.length > 0) {
      const wholeRows = await pg<R[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(missingIds, "TEXT")})`;
      for (const r of wholeRows) loadedRows.set(r.id, normalizeRow(r));
    }
    for (const hit of picked) {
      atoms.push({
        ...toAtom(loadedRows.get(hit.place.id)!),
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
      });
    }
  }
  return { atoms, more: found.length > most || deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost };
}

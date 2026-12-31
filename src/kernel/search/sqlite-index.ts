// SR1, SR2, SR3, SR7, SR11, SR16, SR17: SQLite index-road SQL builders and tiered index search.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { Atom, Found, FoundAtom, Id, SearchIn } from "../../../contract/model";
import { ftsFormsOnlyQueryOf, type EnglishFormPlan } from "../english";
import { delKeysOfWord, ID_NAMED_TYPES, NEAR_QUERY_MAX, NEAR_QUERY_MIN, strip } from "../fold";
import type { FindRankBudget, Place } from "../kernel";
import {
  drawSearchBudget,
  FIND_READS,
  MATCHES_MOST,
  matchInName,
  matchNameWordsInName,
  matchNearInName,
  matchNearMultiWordInName,
  mergeRankedTextBatches,
  nameWordsMatch,
  nearMultiWordIn,
  nearWordIn,
  ROOTS_MATCHES_MOST,
  searchBounds,
  type MultiWordNearPlan,
  type NameTier,
  type NameWordsPlan,
  type RankedTextBatch,
} from "../search-rank";
import { ftsQueryOfWords } from "../text";
import type { SqlitePartialRow, SqlitePlaceSeenRow, SqliteQueryHandle, SqliteSqlParams } from "./sqlite-partial";
import { SQLITE_SEARCH_COLS, SQLITE_SEARCH_OUT, type SqliteSearchHit } from "./sqlite-places";

/** SQLite search tier source descriptor shared by the index road and query-plan tests (SR11, CL4). */
export interface SqliteSearchSource {
  from: string;
  where: string;
  order: string;
  keys: string;
  after: string;
  before: string;
  atom: string;
  bind: Record<string, string | number>;
  start: Record<string, string | number>;
}

const SQLITE_SEARCH_IN =
  `(substr(a.path, 1, instr(a.path || '/', '/') - 1) in (select value from json_each($roots)) or a.path = $ownExact or (a.path >= $lo and a.path < $hi)) and ${SQLITE_SEARCH_OUT}`;
const SQLITE_SEARCH_FAR = "\u{10FFFF}";

/** Shared SQLite index-road SQL builders used identically by the kernel and EXPLAIN QUERY PLAN tests. */
export const sqliteIndexSql = {
  tierCount: (src: SqliteSearchSource) =>
    `select count(*) as n from (select 1 from ${src.from} where ${src.where} and ${src.after} limit $n)`,
  tierCut: (src: SqliteSearchSource) =>
    `select ${src.keys} from ${src.from} where ${src.where} and ${src.after} order by ${src.order} limit 1 offset $n`,
  tierPage: (src: SqliteSearchSource, everywhere: boolean, hasCut: boolean, bySpans = false) =>
    bySpans && !everywhere
      ? `with _sp(lo, hi) as materialized (select value->>0, value->>1 from json_each($spans)) select ${src.keys}, ${SQLITE_SEARCH_COLS} from ${src.from} cross join ${src.atom} where ${src.where} and ${src.after} ${hasCut ? `and ${src.before}` : ""} and exists (select 1 from _sp p where a.path >= p.lo and a.path < p.hi) and ${SQLITE_SEARCH_OUT} order by ${src.order} limit $n`
      : `select ${src.keys}, ${SQLITE_SEARCH_COLS} from ${src.from} cross join ${src.atom} where ${src.where} and ${src.after} ${hasCut ? `and ${src.before}` : ""} and ${everywhere ? SQLITE_SEARCH_OUT : SQLITE_SEARCH_IN} order by ${src.order} limit $n`,
  nameKey: (word: number, qComp: string, eq: boolean, startCur = eq ? "" : SQLITE_SEARCH_FAR): SqliteSearchSource => ({
    from: "name_key k",
    where: eq ? "k.word = $word and k.key = $key and k.key < $end" : "k.word = $word and k.key < $end",
    order: eq ? "k.id" : "k.key, k.id",
    keys: "k.key as ckey, k.id as cur",
    after: eq ? "k.id > $cur" : "(k.key, k.id) > ($key, $cur)",
    before: "(k.key, k.id) < ($cutKey, $cut)",
    atom: "atom a on a.id = k.id",
    bind: { $word: word, $end: qComp + SQLITE_SEARCH_FAR },
    start: { $key: qComp, $cur: startCur },
  }),
  holds: (accented: boolean, qComp: string): SqliteSearchSource => ({
    from: "name_text t",
    where: "name_text match $q",
    order: "t.rowid",
    keys: "t.rowid as cur",
    after: "t.rowid > $cur",
    before: "t.rowid < $cut",
    atom: "name_row r indexed by atom_ix_name_row on r.row = t.rowid cross join atom a on a.id = r.id",
    bind: { $q: `${accented ? "name" : "plain"} : "${qComp.replaceAll('"', '""')}"` },
    start: { $cur: 0 },
  }),
  text: (ftsQuery: string): SqliteSearchSource => ({
    from: "atom_text t",
    where: "atom_text match $q",
    order: "t.rowid desc",
    keys: "t.rowid as cur",
    after: "t.rowid < $cur",
    before: "t.rowid > $cut",
    atom: "atom_text_row r indexed by atom_ix_text_row on r.row = t.rowid cross join atom a on a.id = r.id",
    bind: { $q: ftsQuery },
    start: { $cur: Number.MAX_SAFE_INTEGER },
  }),
  near: (delKey: string): SqliteSearchSource => ({
    from: "name_del k",
    where: "k.del = $del",
    order: "k.id",
    keys: "k.id as cur",
    after: "k.id > $cur",
    before: "k.id < $cut",
    atom: "atom a on a.id = k.id",
    bind: { $del: delKey },
    start: { $cur: "" },
  }),
};

export interface SqliteIndexRoadDeps<R extends SqlitePartialRow> {
  prepare: <T>(sql: string) => SqliteQueryHandle<T>;
  getRow: (id: Id) => R | undefined;
  loadedRows: Map<Id, R>;
  toAtom: (row: R) => Atom;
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
  user: Id;
  within: SearchIn;
  own: Id | undefined;
  most: number;
  everywhere: boolean;
  bySpans: boolean;
  at: Record<string, string>;
  strippedQ: string;
  accented: boolean;
  qComp: string;
  qNameKey: string;
  qNameKeyLen: number;
  qWords: readonly string[];
  nwPlan: NameWordsPlan | null;
  nearEligible: boolean;
  multiNear: MultiWordNearPlan | null;
  formPlan: EnglishFormPlan | null;
}

/** Runs SQLite index-road paged name, text, near, and English word-form tiers within per-user search budgets. */
export async function runSqliteIndexRoad<R extends SqlitePartialRow>(
  deps: SqliteIndexRoadDeps<R>,
): Promise<Found> {
  type CountRow = { n: number };
  type CutRow = { cur: string | number; ckey?: string };
  type MatchRow = SqlitePlaceSeenRow & CutRow;

  const {
    prepare,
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
    user,
    within,
    own,
    most,
    everywhere,
    bySpans,
    at,
    strippedQ,
    accented,
    qComp,
    qNameKey,
    qNameKeyLen,
    qWords,
    nwPlan,
    nearEligible,
    multiNear,
    formPlan,
  } = deps;

  let work = everywhere
    ? drawSearchBudget(ROOTS_MATCHES_MOST, searchBounds.rootsMatchesMost, user, within, qWords)
    : drawSearchBudget(MATCHES_MOST, searchBounds.matchesMost, user, within, qWords);
  let visibleLeft = FIND_READS;
  let visibleStopped = false;
  let workCapHit = false;
  let subCapHit = false;
  const PAGE_OF = FIND_READS + 1;

  const run = async (
    src: SqliteSearchSource,
    take: (row: SqlitePlaceSeenRow) => Promise<boolean>,
    opts?: { match?: (row: SqlitePlaceSeenRow) => boolean; subBudget?: { left: number; hit: boolean } },
  ): Promise<void> => {
    if (work <= 0) {
      workCapHit = true;
      return;
    }
    const sub = opts?.subBudget;
    if (sub !== undefined && sub.left <= 0) {
      sub.hit = true;
      subCapHit = true;
      return;
    }
    const cap = sub !== undefined ? Math.min(work, sub.left) : work;
    const args: SqliteSqlParams = { ...src.bind, ...src.start };
    const many = prepare<CountRow>(sqliteIndexSql.tierCount(src)).getCount({ ...args, $n: cap + 1 });
    let cut: CutRow | null = null;
    if (many > cap) {
      cut = prepare<CutRow>(sqliteIndexSql.tierCut(src)).get({ ...args, $n: cap });
    }
    const spent = Math.min(many, cap);
    work -= spent;
    if (sub !== undefined) sub.left -= spent;
    const st = prepare<MatchRow>(sqliteIndexSql.tierPage(src, everywhere, cut !== null, bySpans));
    let cur: SqliteSqlParams = src.start;
    for (;;) {
      const all: SqliteSqlParams = { ...src.bind, ...cur, $outLo: at.$outLo!, $outHi: at.$outHi!, $n: PAGE_OF };
      if (!everywhere) {
        if (bySpans) {
          all.$spans = at.$spans!;
        } else {
          all.$roots = at.$roots!;
          all.$ownExact = at.$ownExact!;
          all.$lo = at.$lo!;
          all.$hi = at.$hi!;
        }
      }
      if (cut !== null) {
        if (cut.ckey !== undefined) all.$cutKey = cut.ckey;
        all.$cut = cut.cur;
      }
      const rows = st.all(all);
      for (const row of rows) {
        if (taken.has(row.id)) continue;
        if (ID_NAMED_TYPES.has(row.type)) {
          taken.add(row.id);
          continue;
        }
        if (opts?.match !== undefined && !opts.match(row)) continue;
        taken.add(row.id);
        if (!(await take(row))) {
          if (visibleStopped) return;
          if (deps.getHiddenAsked() >= listLookAtMost) {
            workCapHit = true;
            return;
          }
          continue;
        }
        if (--visibleLeft <= 0) {
          visibleStopped = true;
          return;
        }
      }
      if (rows.length < PAGE_OF) break;
      const last = rows[rows.length - 1]!;
      cur = last.ckey !== undefined ? { $key: last.ckey, $cur: last.cur } : { $cur: last.cur };
    }
    if (cut !== null) {
      if (sub !== undefined && work > 0) {
        sub.hit = true;
        subCapHit = true;
      } else {
        workCapHit = true;
      }
    }
  };

  const takeFiltered = async (row: SqlitePlaceSeenRow, these: SqlitePlaceSeenRow[]): Promise<boolean> => {
    if (!(await visible(row))) return false;
    if (!matchesFilters(row)) {
      if (hasFilters && deps.incFilteredOut() >= filteredOutMost) visibleStopped = true;
      return false;
    }
    return these.push(row) > 0;
  };
  const runNameTier = async (kind: NameTier, src: SqliteSearchSource): Promise<void> => {
    const these: SqlitePlaceSeenRow[] = [];
    await run(src, row => takeFiltered(row, these));
    these.sort(compareNameTier);
    for (const row of these) found.push({ place: row, found: "name", tier: kind });
  };
  const going = () => found.length <= most && !visibleStopped && !workCapHit;

  // 1. SC9 + SR1 + SR3: name tiers (unless `in === "text"`).
  if (within !== "text") {
    const w = accented ? 0 : 2;
    await runNameTier("equal", sqliteIndexSql.nameKey(w, qNameKey, true));
    if (going()) await runNameTier("begins", sqliteIndexSql.nameKey(w, qNameKey, false));
    if (going()) await runNameTier("word", sqliteIndexSql.nameKey(w + 1, qNameKey, false, ""));
    if (qNameKeyLen >= 3 && going()) {
      await runNameTier("holds", sqliteIndexSql.holds(accented, qNameKey));
    }
    if (nwPlan !== null && going()) {
      const these: SqlitePlaceSeenRow[] = [];
      const wordsBudget = { left: Math.floor(work / 2), hit: false };
      if (wordsBudget.left <= 0) {
        subCapHit = true;
      } else {
        const probeWord = async (wordIdx: number): Promise<void> => {
          await run(
            sqliteIndexSql.nameKey(wordIdx, nwPlan.probe, false, ""),
            row => takeFiltered(row, these),
            {
              match: row => nameWordsMatch(row.name, nwPlan, accented),
              subBudget: wordsBudget,
            },
          );
        };
        await probeWord(w);
        if (going() && !wordsBudget.hit) await probeWord(w + 1);
        these.sort(compareNameTier);
        for (const row of these) found.push({ place: row, found: "name", tier: "words" });
      }
    }
  }

  // 2. SR7 + SR3 + SR16: text word index (unless `in === "names"`), ranked by local bands within SR16 budget.
  const exactThese: SqlitePlaceSeenRow[] = [];
  if (within !== "names" && qWords.length > 0 && going()) {
    await run(sqliteIndexSql.text(ftsQueryOfWords(qWords)), row => takeFiltered(row, exactThese));
    exactThese.sort(compareTextTier);
  }

  const collectFormsIndex = async (): Promise<SqlitePlaceSeenRow[]> => {
    // 2b. SR17 + SR3 + SR16: English word-form matches (excludes exact hits via FTS5 `NOT`).
    if (formPlan === null || !going()) return [];
    const these: SqlitePlaceSeenRow[] = [];
    await run(sqliteIndexSql.text(ftsFormsOnlyQueryOf(formPlan, ftsQueryOfWords(qWords))), row => takeFiltered(row, these));
    these.sort(compareTextTier);
    return these;
  };

  const runNearIndex = async (beforeForms: boolean): Promise<void> => {
    // 3. SR2 + SR3: near tier (one typo on a single word of 4..24 chars, or 1 edited word in a 2..8 word query).
    if (!((nearEligible || multiNear !== null) && going())) return;
    const qNearChars = nearEligible ? [...strippedQ] : [];
    if (multiNear === null && (qNearChars.length < NEAR_QUERY_MIN || qNearChars.length > NEAR_QUERY_MAX)) return;
    const nearBudget = beforeForms ? { left: Math.floor(work / 2), hit: false } : undefined;
    if (nearBudget !== undefined && nearBudget.left <= 0) {
      subCapHit = true;
      return;
    }
    const delKeys = multiNear !== null ? multiNear.delKeys : delKeysOfWord(strippedQ);
    const these: SqlitePlaceSeenRow[] = [];
    for (const delKey of delKeys) {
      await run(
        sqliteIndexSql.near(delKey),
        row => takeFiltered(row, these),
        {
          match: row => (multiNear !== null ? nearMultiWordIn(strip(row.name), multiNear) : nearWordIn(strip(row.name), qNearChars)),
          ...(nearBudget !== undefined ? { subBudget: nearBudget } : {}),
        },
      );
      if (visibleStopped || workCapHit || (nearBudget?.hit ?? false)) break;
    }
    these.sort(compareNameTier);
    for (const place of these) found.push({ place, found: "near" });
  };

  // SR6 (SR2, SR16, SR17): when a further visible exact text matched, order exact and word-form
  // hits together by band (exact before form in the same band), then near names; otherwise near names before word forms.
  if (exactThese.length === 0) {
    await runNearIndex(within !== "names" && formPlan !== null);
    const formThese = await collectFormsIndex();
    if (formThese.length > 0) {
      const orderedForms =
        found.length >= most
          ? formThese
          : mergeRankedTextBatches({ scored: [], unscored: [] }, rankFormRows(formThese), own);
      for (const row of orderedForms) found.push({ place: row, found: "text", matched: [] });
    }
  } else if (found.length >= most) {
    for (const row of exactThese) found.push({ place: row, found: "text", matched: [] });
  } else {
    const exactBatch = rankTextRows(exactThese);
    const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
    const formThese = skipForms ? [] : await collectFormsIndex();
    const formsBatch: RankedTextBatch<SqlitePlaceSeenRow> =
      formThese.length > 0 ? rankFormRows(formThese) : { scored: [], unscored: [] };
    for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
      found.push({ place: row, found: "text", matched: [] });
    }
    await runNearIndex(false);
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
  return { atoms, more: found.length > most || visibleStopped || workCapHit || subCapHit };
}

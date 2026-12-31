// SR1, SR2, SR3, SR7, SR11, SR16, SR17, CL4: PostgreSQL index-road SQL builders and tiered index search.
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { TransactionSQL } from "bun";
import type { Atom, Found, FoundAtom, Id, SearchIn } from "../../../contract/model";
import { pgTsFormsOnlyQueryOf, type EnglishFormPlan } from "../english";
import { ID_NAMED_TYPES, strip } from "../fold";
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
  recordSearchWork,
  ROOTS_MATCHES_MOST,
  searchBounds,
  type MultiWordNearPlan,
  type NameTier,
  type NameWordsPlan,
  type RankedTextBatch,
} from "../search-rank";
import { pgTsQueryOf, trigramsOf } from "../text";
import type { PgPartialRow, PgPlaceSeenRow } from "./postgres-partial";
import type { PgSearchHit } from "./postgres-places";

/** Source descriptor for PostgreSQL index-road search queries shared with `postgres.test.ts` (CL4). */
export interface PgSearchSource {
  readonly from: string;
  readonly where: string;
  readonly order: string;
  readonly keys: string;
  readonly selectKeys: string;
  readonly after: string;
  readonly params: readonly unknown[];
}

/** Place filter descriptor for PostgreSQL index-road pages. */
export interface PgPlaceFilter {
  readonly everywhere: boolean;
  readonly rootNames: readonly string[];
  readonly ownExact: string;
  readonly loBound: string;
  readonly hiBound: string;
  readonly spanLo?: readonly string[];
  readonly spanHi?: readonly string[];
  readonly outLo: string;
  readonly outHi: string;
  readonly closedPermRanges: readonly [string, string][];
}

/** Shared PostgreSQL index-road SQL builders used identically by `findAsPg` and `postgres.test.ts` plan checks. */
export const pgIndexSql = {
  nameKey: (word: number, qComp: string, eq: boolean, curKey: string, curId: string, end: string): PgSearchSource =>
    eq
      ? {
          from: "name_key",
          where: "word = $1 AND key = $2",
          order: "id ASC",
          keys: "key, id",
          selectKeys: "m.key AS ckey, m.id AS cid",
          after: "id > $3",
          params: [word, qComp, curId],
        }
      : {
          from: "name_key",
          where: "word = $1 AND key < $2",
          order: "key ASC, id ASC",
          keys: "key, id",
          selectKeys: "m.key AS ckey, m.id AS cid",
          after: "(key, id) > ($3, $4)",
          params: [word, end, curKey, curId],
        },
  holds: (accented: boolean, trigrams: readonly string[], qComp: string, afterId: string): PgSearchSource => {
    const col = accented ? "name" : "plain";
    return {
      from: "name_text",
      where: `${col}_trgm @> $1::text[] AND strpos(${col}, $2) > 0`,
      order: "id ASC",
      keys: "id",
      selectKeys: "m.id AS cid",
      after: "id > $3",
      params: [trigrams, qComp, afterId],
    };
  },
  text: (tsQuery: string, beforeSeq: string | null): PgSearchSource => ({
    from: "atom_text",
    where: "tsv @@ $1::tsquery",
    order: "seq DESC",
    keys: "id, seq",
    selectKeys: "m.seq::text AS cseq",
    after: beforeSeq === null ? "" : "seq < $2::bigint",
    params: beforeSeq === null ? [tsQuery] : [tsQuery, beforeSeq],
  }),
  near: (delKey: string, afterId: string): PgSearchSource => ({
    from: "name_del",
    where: "del = $1",
    order: "id ASC",
    keys: "id",
    selectKeys: "m.id AS cid",
    after: "id > $2",
    params: [delKey, afterId],
  }),
  tierCount: (src: PgSearchSource, limit: number): { sql: string; params: unknown[] } => {
    const params = [...src.params, limit];
    const whereClause = src.after ? `${src.where} AND ${src.after}` : src.where;
    return {
      sql: `SELECT count(*)::int AS n FROM (
        SELECT 1 FROM ${src.from}
        WHERE ${whereClause}
        LIMIT $${params.length}
      ) s`,
      params,
    };
  },
  tierPage: (src: PgSearchSource, filter: PgPlaceFilter, tierLeft: number, pageOf: number): { sql: string; params: unknown[] } => {
    const params: unknown[] = [...src.params, tierLeft];
    const limIdx = params.length;
    const whereClause = src.after ? `${src.where} AND ${src.after}` : src.where;
    const preds: string[] = [];
    if (!filter.everywhere) {
      if (filter.spanLo !== undefined && filter.spanHi !== undefined) {
        params.push(filter.spanLo, filter.spanHi);
        preds.push(
          `EXISTS (SELECT 1 FROM unnest($${params.length - 1}::text[], $${params.length}::text[]) s(lo, hi) WHERE a.path COLLATE "C" >= s.lo AND a.path COLLATE "C" < s.hi)`,
        );
      } else {
        params.push(filter.rootNames, filter.ownExact, filter.loBound, filter.hiBound);
        const rIdx = params.length - 3;
        preds.push(
          `(split_part(a.path, '/', 1) = ANY($${rIdx}::text[]) OR a.path COLLATE "C" = $${rIdx + 1} OR (a.path COLLATE "C" >= $${rIdx + 2} AND a.path COLLATE "C" < $${rIdx + 3}))`,
        );
      }
    }
    if (filter.outLo !== "") {
      params.push(filter.outLo, filter.outHi);
      preds.push(`NOT (a.path COLLATE "C" >= $${params.length - 1} AND a.path COLLATE "C" < $${params.length})`);
    }
    if (filter.closedPermRanges.length > 0) {
      params.push(
        filter.closedPermRanges.map(r => r[0]),
        filter.closedPermRanges.map(r => r[1]),
      );
      preds.push(
        `NOT EXISTS (SELECT 1 FROM unnest($${params.length - 1}::text[], $${params.length}::text[]) c(lo, hi) WHERE a.path COLLATE "C" >= c.lo AND a.path COLLATE "C" < c.hi)`,
      );
    }
    params.push(pageOf);
    const pageIdx = params.length;
    const filterSql = preds.length > 0 ? `\n      WHERE ${preds.join(" AND ")}` : "";
    return {
      sql: `WITH m AS MATERIALIZED (
        SELECT ${src.keys}, row_number() OVER () AS rn
        FROM (
          SELECT ${src.keys} FROM ${src.from}
          WHERE ${whereClause}
          ORDER BY ${src.order}
          LIMIT $${limIdx}
        ) sub
      )
      SELECT m.rn::int AS rn, ${src.selectKeys}, a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
      FROM m
      CROSS JOIN LATERAL (
        SELECT id, parent_id, path, name, type, system, updated_at
        FROM atom WHERE id = m.id LIMIT 1
      ) a${filterSql}
      ORDER BY m.rn ASC
      LIMIT $${pageIdx}`,
      params,
    };
  },
};

export interface PgIndexRoadDeps<R extends PgPartialRow> {
  pg: TransactionSQL;
  loadedRows: Map<Id, R>;
  normalizeRow: (row: R) => R;
  normalizePlaceWithAt: (row: PgPlaceSeenRow) => PgPlaceSeenRow;
  toAtom: (row: R) => Atom;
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
  incFilteredOut: () => number;
  found: PgSearchHit[];
  taken: Set<Id>;
  rankBudget: FindRankBudget;
  user: Id;
  within: SearchIn;
  own: Id | undefined;
  most: number;
  everywhere: boolean;
  rootNames: readonly string[];
  ownExact: string;
  loBound: string;
  hiBound: string;
  bySpans: boolean;
  loArr: readonly string[];
  hiArr: readonly string[];
  outLo: string;
  outHi: string;
  closedPermRanges: readonly [string, string][];
  strippedQ: string;
  accented: boolean;
  qComp: string;
  qNameKey: string;
  qNameKeyLen: number;
  qWords: readonly string[];
  nwPlan: NameWordsPlan | null;
  nearEligible: boolean;
  multiNear: MultiWordNearPlan | null;
  delKeys: readonly string[];
  formPlan: EnglishFormPlan | null;
}

const VISIBLE_SLICE = 64;

/** Runs PostgreSQL index-road paged name, text, near, and English word-form tiers within per-user search budgets. */
export async function runPgIndexRoad<R extends PgPartialRow>(
  deps: PgIndexRoadDeps<R>,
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
    user,
    within,
    own,
    most,
    everywhere,
    rootNames,
    ownExact,
    loBound,
    hiBound,
    bySpans,
    loArr,
    hiArr,
    outLo,
    outHi,
    closedPermRanges,
    strippedQ,
    accented,
    qComp,
    qNameKey,
    qNameKeyLen,
    qWords,
    nwPlan,
    nearEligible,
    multiNear,
    delKeys,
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
  const currentPlaceFilter = (): PgPlaceFilter => ({
    everywhere,
    rootNames,
    ownExact,
    loBound,
    hiBound,
    ...(bySpans ? { spanLo: loArr, spanHi: hiArr } : {}),
    outLo,
    outHi,
    closedPermRanges,
  });

  type PgMatchRow = PgPlaceSeenRow & { rn: number; ckey?: string; cid?: string; cseq?: string };
  const runPgTier = async (
    srcOf: () => PgSearchSource,
    advance: (last: PgMatchRow) => void,
    take: (row: PgPlaceSeenRow) => Promise<boolean>,
    opts?: {
      match?: (row: PgPlaceSeenRow) => boolean;
      subBudget?: { left: number; hit: boolean };
    },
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
    const countQ = pgIndexSql.tierCount(srcOf(), cap + 1);
    const many = (((await pg.unsafe(countQ.sql, countQ.params)) as { n: number }[])[0]?.n ?? 0);
    recordSearchWork(many);
    let tierLeft = Math.min(many, cap);
    const tierCut = many > cap;
    work -= tierLeft;
    if (sub !== undefined) sub.left -= tierLeft;

    // SR11, CL4: always execute page 1 so 0 vs 1 hidden match runs the same statements.
    // With a filter, grow the visibility slice 64 -> 128 -> 256 -> 512 (never counting unreached rows).
    let visSlice = VISIBLE_SLICE;
    do {
      const pageQ = pgIndexSql.tierPage(srcOf(), currentPlaceFilter(), Math.max(1, tierLeft), PAGE_OF);
      const rows = (await pg.unsafe(pageQ.sql, pageQ.params)) as PgMatchRow[];
      recordSearchWork(rows.length);
      if (rows.length === 0) break;
      for (let i = 0; i < rows.length; ) {
        const slice = rows.slice(i, i + visSlice);
        i += slice.length;
        const matchedRows: PgPlaceSeenRow[] = [];
        for (const raw of slice) {
          if (taken.has(raw.id)) continue;
          if (ID_NAMED_TYPES.has(raw.type)) {
            taken.add(raw.id);
            continue;
          }
          const row = normalizePlaceWithAt(raw);
          if (opts?.match !== undefined && !opts.match(row)) continue;
          matchedRows.push(row);
        }
        if (matchedRows.length > 0) await prepareVisible(matchedRows);
        for (const row of matchedRows) {
          if (taken.has(row.id)) continue;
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
        if (hasFilters && visSlice < 512) visSlice = Math.min(512, visSlice * 2);
      }
      if (rows.length < PAGE_OF) break;
      const last = rows[rows.length - 1]!;
      tierLeft -= last.rn;
      if (tierLeft <= 0) break;
      advance(last);
    } while (tierLeft > 0);
    if (tierCut) {
      if (sub !== undefined && work > 0) {
        sub.hit = true;
        subCapHit = true;
      } else {
        workCapHit = true;
      }
    }
  };
  const going = () => found.length <= most && !visibleStopped && !workCapHit;
  const FAR = "\u{10FFFF}";

  const takeFiltered = async (row: PgPlaceSeenRow, these: PgPlaceSeenRow[]): Promise<boolean> => {
    if (!(await visible(row))) return false;
    if (!matchesFilters(row)) {
      if (hasFilters && deps.incFilteredOut() >= filteredOutMost) visibleStopped = true;
      return false;
    }
    return these.push(row) > 0;
  };

  // 1. SC9 + SR1 + SR3 + CL4: matches-leading name tiers with LATERAL atom_pkey lookup.
  if (within !== "text") {
    const wWhole = accented ? 0 : 2;
    const wWord = accented ? 1 : 3;
    const end = qNameKey + FAR;
    const qTrigrams = qNameKeyLen >= 3 ? trigramsOf(qNameKey) : [];

    const runNameKey = async (kind: Exclude<NameTier, "words">, word: number, eq: boolean, target = qNameKey, rangeEnd = end, skipExact = kind === "begins"): Promise<void> => {
      const these: PgPlaceSeenRow[] = [];
      let curKey = target;
      let curId = eq ? "" : skipExact ? FAR : "";
      await runPgTier(
        () => pgIndexSql.nameKey(word, target, eq, curKey, curId, rangeEnd),
        last => {
          curKey = last.ckey!;
          curId = last.cid!;
        },
        row => takeFiltered(row, these),
      );
      these.sort(compareNameTier);
      for (const row of these) found.push({ place: row, found: "name", tier: kind });
    };

    await runNameKey("equal", wWhole, true);
    if (going()) await runNameKey("begins", wWhole, false);
    if (going()) await runNameKey("word", wWord, false);

    if (qNameKeyLen >= 3 && qTrigrams.length > 0 && going()) {
      const these: PgPlaceSeenRow[] = [];
      let afterId = "";
      await runPgTier(
        () => pgIndexSql.holds(accented, qTrigrams, qNameKey, afterId),
        last => {
          afterId = last.cid!;
        },
        row => takeFiltered(row, these),
      );
      these.sort(compareNameTier);
      for (const row of these) found.push({ place: row, found: "name", tier: "holds" });
    }

    if (nwPlan !== null && going()) {
      const probeEnd = nwPlan.probe + FAR;
      const wordHits: PgPlaceSeenRow[] = [];
      const wordsBudget = { left: Math.floor(work / 2), hit: false };
      if (wordsBudget.left <= 0) {
        subCapHit = true;
      } else {
        const probeWord = async (wordIdx: number): Promise<void> => {
          let curKey = nwPlan.probe;
          let curId = "";
          await runPgTier(
            () => pgIndexSql.nameKey(wordIdx, nwPlan.probe, false, curKey, curId, probeEnd),
            last => {
              curKey = last.ckey!;
              curId = last.cid!;
            },
            row => takeFiltered(row, wordHits),
            {
              match: row => nameWordsMatch(row.name, nwPlan, accented),
              subBudget: wordsBudget,
            },
          );
        };
        await probeWord(wWhole);
        if (going() && !wordsBudget.hit) await probeWord(wWord);
        wordHits.sort(compareNameTier);
        for (const row of wordHits) found.push({ place: row, found: "name", tier: "words" });
      }
    }
  }

  // 2. SR7 + SR3 + SR16 + CL4: matches-leading text word index (`atom_text` GIN on `tsv`, ordered by `seq DESC`).
  const exactThese: PgPlaceSeenRow[] = [];
  if (within !== "names" && qWords.length > 0 && going()) {
    const tsQuery = pgTsQueryOf(qWords);
    let beforeSeq: string | null = null;
    await runPgTier(
      () => pgIndexSql.text(tsQuery, beforeSeq),
      last => {
        beforeSeq = last.cseq!;
      },
      row => takeFiltered(row, exactThese),
    );
    exactThese.sort(compareTextTier);
  }

  const collectFormsIndex = async (): Promise<PgPlaceSeenRow[]> => {
    // 2b. SR17 + SR3 + SR16 + CL4: English word-form matches (excludes exact hits via `& !(exact)`).
    if (formPlan === null || !going()) return [];
    const tsFormsQuery = pgTsFormsOnlyQueryOf(formPlan, pgTsQueryOf(qWords));
    const these: PgPlaceSeenRow[] = [];
    let beforeSeq: string | null = null;
    // CL4, SR17: PG's `tsquerysel` inflates selectivity for multi-form OR `tsquery` (~0.5% per missing lexeme),
    // which can trigger a full `Seq Scan` on `atom_text` instead of `atom_text_ix_tsv` GIN.
    // Save the prior setting and restore only after success so a failed statement's real error is never
    // replaced by `25P02`; transaction or savepoint rollback restores transaction-local GUCs automatically.
    const prevSeqScan = (await pg<{ prev: string }[]>`SELECT current_setting('enable_seqscan') AS prev`)[0]?.prev ?? "on";
    if (prevSeqScan !== "off") {
      await pg`SELECT set_config('enable_seqscan', 'off', true)`;
    }
    await runPgTier(
      () => pgIndexSql.text(tsFormsQuery, beforeSeq),
      last => {
        beforeSeq = last.cseq!;
      },
      row => takeFiltered(row, these),
    );
    if (prevSeqScan !== "off") {
      await pg`SELECT set_config('enable_seqscan', ${prevSeqScan}, true)`;
    }
    these.sort(compareTextTier);
    return these;
  };

  const runNearIndex = async (beforeForms: boolean): Promise<void> => {
    // 3. SR2 + SR3 + CL4: matches-leading near tier (one-edit Damerau-Levenshtein via `name_del`, single- or multi-word).
    if (!(delKeys.length > 0 && going())) return;
    const nearBudget = beforeForms ? { left: Math.floor(work / 2), hit: false } : undefined;
    if (nearBudget !== undefined && nearBudget.left <= 0) {
      subCapHit = true;
      return;
    }
    const qNearChars = nearEligible ? [...strippedQ] : [];
    const these: PgPlaceSeenRow[] = [];
    for (const delKey of delKeys) {
      let afterId = "";
      await runPgTier(
        () => pgIndexSql.near(delKey, afterId),
        last => {
          afterId = last.cid!;
        },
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
          : mergeRankedTextBatches({ scored: [], unscored: [] }, await rankFormRows(formThese), own);
      for (const row of orderedForms) found.push({ place: row, found: "text", matched: [] });
    }
  } else if (found.length >= most) {
    for (const row of exactThese) found.push({ place: row, found: "text", matched: [] });
  } else {
    const exactBatch = await rankTextRows(exactThese);
    const skipForms = Math.floor(rankBudget.docsLeft / 2) === 0 && found.length + exactBatch.scored.length > most;
    const formThese = skipForms ? [] : await collectFormsIndex();
    const formsBatch: RankedTextBatch<PgPlaceSeenRow> =
      formThese.length > 0 ? await rankFormRows(formThese) : { scored: [], unscored: [] };
    for (const row of mergeRankedTextBatches(exactBatch, formsBatch, own)) {
      found.push({ place: row, found: "text", matched: [] });
    }
    await runNearIndex(false);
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
  return { atoms, more: found.length > most || visibleStopped || workCapHit || subCapHit };
}

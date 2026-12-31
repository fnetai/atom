// SR6, SR7, SR16, SC7, CL4: PostgreSQL places-road zero-hit partial word fallback (`N >= 3`).
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { TransactionSQL } from "bun";
import type { Atom, Found, FoundAtom, Id, JsonObject, SearchIn } from "../../../contract/model";
import { pgTsSlotQueryOf, type EnglishFormPlan } from "../english";
import { ID_NAMED_TYPES } from "../fold";
import type { FindRankBudget, Place } from "../kernel";
import {
  compareNameHits,
  comparePartialCandidate,
  comparePartialTextHits,
  FIND_READS,
  isOwnPath,
  recordSearchWork,
  type PartialCandidate,
  type PartialRankedPlace,
} from "../search-rank";
import {
  compilePartialNameMatcher,
  matchPartialNameIn,
  popcount8,
  scorePartialMatch,
  type SearchPath,
} from "../text";

export type PgPlaceSeenRow = Place & { updated_at: string };

/**
 * Builds the parameterized PG places-road SQL for zero-hit partial fallback using the same
 * `MATERIALIZED` places + `LATERAL` lookups on `name_text` and `atom_text` as `buildPgPlacesQuerySql` (SR6, SR11, CL4).
 */
export function buildPgPartialPlacesQuerySql(opts: {
  loArr: readonly string[];
  hiArr: readonly string[];
  outLo: string;
  outHi: string;
  includeNames: boolean;
  words: readonly string[];
  includeText: boolean;
  tsQueries: readonly string[];
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [opts.loArr, opts.hiArr];
  let outClause = "";
  if (opts.outLo !== "") {
    params.push(opts.outLo, opts.outHi);
    outClause = `\n          AND NOT (a.path COLLATE "C" >= $${params.length - 1} AND a.path COLLATE "C" < $${params.length})`;
  }
  const placesCte = `
    WITH places AS MATERIALIZED (
      SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
      FROM unnest($1::text[], $2::text[]) p(lo, hi)
      CROSS JOIN LATERAL (
        SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at
        FROM atom a
        WHERE a.path COLLATE "C" >= p.lo AND a.path COLLATE "C" < p.hi${outClause}
      ) a
    )`;

  const nameConds: string[] = [];
  if (opts.includeNames) {
    for (const w of opts.words) {
      params.push(w);
      nameConds.push(`strpos(n.plain, $${params.length}) > 0`);
    }
  }
  const textConds: string[] = [];
  const textMaskTerms: string[] = [];
  if (opts.includeText) {
    for (let i = 0; i < opts.tsQueries.length; i++) {
      params.push(opts.tsQueries[i]!);
      const pIdx = params.length;
      const bit = 1 << i;
      textConds.push(`t.tsv @@ $${pIdx}::tsquery`);
      textMaskTerms.push(`CASE WHEN t.tsv @@ $${pIdx}::tsquery THEN ${bit} ELSE 0 END`);
    }
  }

  if (opts.includeNames && opts.includeText && nameConds.length > 0 && textConds.length > 0) {
    const maskExpr = textMaskTerms.map(term => `(${term})`).join(" + ");
    const sql = `${placesCte}
    SELECT p.*, (CASE WHEN t.id IS NOT NULL THEN (${maskExpr}) ELSE 0 END)::int AS text_mask
    FROM places p
    LEFT JOIN LATERAL (SELECT n.plain FROM name_text n WHERE n.id = p.id LIMIT 1) n ON true
    LEFT JOIN LATERAL (SELECT t.id, t.tsv FROM atom_text t WHERE t.id = p.id LIMIT 1) t ON true
    WHERE (n.plain IS NOT NULL AND (${nameConds.join(" OR ")}))
       OR (t.id IS NOT NULL AND (${textConds.join(" OR ")}))`;
    return { sql, params };
  }

  if (opts.includeNames && nameConds.length > 0) {
    const sql = `${placesCte}
    SELECT p.*, 0::int AS text_mask
    FROM places p
    CROSS JOIN LATERAL (
      SELECT 1 FROM name_text n WHERE n.id = p.id AND (${nameConds.join(" OR ")}) LIMIT 1
    ) h`;
    return { sql, params };
  }

  if (opts.includeText && textConds.length > 0) {
    const maskExpr = textMaskTerms.join(" + ");
    const sql = `${placesCte}
    SELECT p.*, (${maskExpr})::int AS text_mask
    FROM places p
    CROSS JOIN LATERAL (
      SELECT t.tsv FROM atom_text t WHERE t.id = p.id AND (${textConds.join(" OR ")}) LIMIT 1
    ) t`;
    return { sql, params };
  }

  return {
    sql: `${placesCte} SELECT p.*, 0::int AS text_mask FROM places p WHERE false`,
    params,
  };
}

export interface PgPartialRow {
  id: string;
  doc: string;
}

export interface PgPartialDeps<R extends PgPartialRow> {
  pg: TransactionSQL;
  loadedRows: Map<Id, R>;
  normalizeRow: (row: R) => R;
  normalizePlaceWithAt: (row: PgPlaceSeenRow) => PgPlaceSeenRow;
  toAtom: (row: R) => Atom;
  searchPathsCached: (typeName: string) => Promise<SearchPath[]>;
  checkSorted: <T>(
    items: readonly T[],
    placeOf: (item: T) => PgPlaceSeenRow,
    onVisible: (item: T) => void,
    stopWhen?: () => boolean,
  ) => Promise<void>;
  matchesFilters: (row: PgPlaceSeenRow) => boolean;
  hasFilters: boolean;
  listLookAtMost: number;
  filteredOutMost: number;
  getHiddenAsked: () => number;
  getFilteredOut: () => number;
  incFilteredOut: () => void;
  rankBudget: FindRankBudget;
  within: SearchIn;
  own: Id | undefined;
  most: number;
  qWords: readonly string[];
  needPartial: number;
  lastQIsPrefix: boolean;
  formPlan: EnglishFormPlan | null;
}

/** Finalizes visible PG partial fallback candidates with bounded doc reads and local text ranking (SR6, SR16). */
export async function finalizePgPartial<R extends PgPartialRow>(
  deps: PgPartialDeps<R>,
  candMap: Map<Id, PartialCandidate<PgPlaceSeenRow>>,
  partialMore: boolean,
): Promise<Found> {
  const { pg, loadedRows, normalizeRow, toAtom, searchPathsCached, rankBudget, within, own, most, qWords, needPartial, formPlan } = deps;
  if (candMap.size === 0) {
    return { atoms: [], more: partialMore };
  }
  const list = [...candMap.values()].sort(comparePartialCandidate);
  if (within === "names") {
    const kept = list.filter(c => c.nameHits >= needPartial);
    if (kept.length === 0) return { atoms: [], more: partialMore };
    kept.sort((a, b) => b.nameHits - a.nameHits || compareNameHits(a.row, b.row, own));
    const picked = kept.slice(0, most);
    const missingIds = picked.map(c => c.row.id).filter(id => !loadedRows.has(id));
    if (missingIds.length > 0) {
      const wholeRows = await pg<R[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(missingIds, "TEXT")})`;
      for (const r of wholeRows) loadedRows.set(r.id, normalizeRow(r));
    }
    const atoms: FoundAtom[] = picked.map(c => ({
      ...toAtom(loadedRows.get(c.row.id)!),
      found: "name",
      matched: matchPartialNameIn(c.row.name, qWords),
    }));
    return { atoms, more: kept.length > most || partialMore, partial: true };
  }

  const candRows = list.slice(0, Math.max(0, rankBudget.docsLeft)).map(c => c.row);
  const bytesById = new Map<Id, number>();
  if (candRows.length > 0 && rankBudget.docsLeft > 0 && rankBudget.bytesLeft > 0) {
    const byteRows = await pg<{ id: Id; bytes: number }[]>`
      SELECT id, octet_length(doc)::int AS bytes FROM atom WHERE id = ANY(${pg.array(candRows.map(r => r.id), "TEXT")})
    `;
    recordSearchWork(byteRows.length);
    for (const br of byteRows) bytesById.set(br.id, Number(br.bytes));
  }

  const toReadIds: Id[] = [];
  let readStopped = false;
  let budgetExceeded = list.length > candRows.length || (candRows.length > 0 && rankBudget.bytesLeft <= 0);
  for (const c of list) {
    if (readStopped) break;
    const bytes = bytesById.get(c.row.id);
    if (bytes !== undefined && rankBudget.docsLeft > 0 && bytes <= rankBudget.bytesLeft) {
      toReadIds.push(c.row.id);
      rankBudget.docsLeft -= 1;
      rankBudget.bytesLeft -= bytes;
    } else {
      readStopped = true;
      budgetExceeded = true;
    }
  }
  const toReadSet = new Set(toReadIds);
  const missingLoad = toReadIds.filter(id => !loadedRows.has(id));
  if (missingLoad.length > 0) {
    const wholeRows = await pg<R[]>`
      SELECT * FROM atom WHERE id = ANY(${pg.array(missingLoad, "TEXT")})
    `;
    recordSearchWork(wholeRows.length);
    for (const wr of wholeRows) loadedRows.set(wr.id, normalizeRow(wr));
  }

  const ranked: Array<{ row: PgPlaceSeenRow; found: "name" | "text" } & PartialRankedPlace> = [];
  for (const c of list) {
    if (toReadSet.has(c.row.id)) {
      const norm = loadedRows.get(c.row.id);
      if (norm) {
        const parsed = JSON.parse(norm.doc) as JsonObject;
        const paths = await searchPathsCached(c.row.type);
        const sc = scorePartialMatch(
          parsed,
          c.row.name,
          paths,
          qWords,
          c.row.type === "atom.file.markdown",
          { includeName: within !== "text", includeText: true, formPlan },
        );
        if (sc.matchedWords >= needPartial) {
          ranked.push({
            row: c.row,
            found: sc.bodyMatchedWords > 0 ? "text" : "name",
            matchedWords: sc.matchedWords,
            band: sc.band,
            isForm: sc.isForm,
            nameHits: sc.nameHits,
            tfScore: sc.tfScore,
            id: c.row.id,
            path: c.row.path,
            name: c.row.name,
            updated_at: c.row.updated_at,
          });
        }
        continue;
      }
    }
    if (within !== "text" && c.nameHits >= needPartial) {
      ranked.push({
        row: c.row,
        found: "name",
        matchedWords: c.nameHits,
        band: 5,
        isForm: false,
        nameHits: c.nameHits,
        tfScore: 0,
        id: c.row.id,
        path: c.row.path,
        name: c.row.name,
        updated_at: c.row.updated_at,
      });
    }
  }
  if (ranked.length === 0) return { atoms: [], more: partialMore || budgetExceeded };
  ranked.sort((a, b) => comparePartialTextHits(a, b, own));
  const picked = ranked.slice(0, most);
  const missingPicked = picked.map(r => r.row.id).filter(id => !loadedRows.has(id));
  if (missingPicked.length > 0) {
    const wholeRows = await pg<R[]>`SELECT * FROM atom WHERE id = ANY(${pg.array(missingPicked, "TEXT")})`;
    for (const r of wholeRows) loadedRows.set(r.id, normalizeRow(r));
  }
  const atoms: FoundAtom[] = picked.map(r => ({
    ...toAtom(loadedRows.get(r.row.id)!),
    found: r.found,
    matched: r.found === "name" ? matchPartialNameIn(r.row.name, qWords) : [],
  }));
  return { atoms, more: ranked.length > most || partialMore || budgetExceeded, partial: true };
}

/** Runs PostgreSQL zero-hit partial word fallback over places-road candidates, returning null when none qualify. */
export async function runPgPartialFallback<R extends PgPartialRow>(
  deps: PgPartialDeps<R>,
  candidates: PgPlaceSeenRow[],
  byId: Map<Id, PgPlaceSeenRow>,
  partialPlacesScope?: { loArr: string[]; hiArr: string[]; outLo: string; outHi: string },
): Promise<Found | null> {
  const { pg, normalizePlaceWithAt, checkSorted, matchesFilters, hasFilters, within, own, qWords, needPartial, lastQIsPrefix, formPlan, listLookAtMost, filteredOutMost } = deps;
  const matcher = compilePartialNameMatcher(qWords);
  const nameMaskCache = new Map<Id, number>();
  const getNameMask = (row: PgPlaceSeenRow): number => {
    if (within === "text") return 0;
    let m = nameMaskCache.get(row.id);
    if (m === undefined) {
      m = matcher.nameMaskOf(row.name);
      nameMaskCache.set(row.id, m);
    }
    return m;
  };

  const candMap = new Map<Id, PartialCandidate<PgPlaceSeenRow>>();
  const ensureEntry = (row: PgPlaceSeenRow): PartialCandidate<PgPlaceSeenRow> => {
    let entry = candMap.get(row.id);
    if (entry === undefined) {
      const nameMask = getNameMask(row);
      entry = {
        row,
        own: isOwnPath(row.path, own),
        nameMask,
        textMask: 0,
        knownWords: popcount8(nameMask),
        nameHits: popcount8(nameMask),
        hitViaText: false,
      };
      candMap.set(row.id, entry);
    }
    return entry;
  };

  if (partialPlacesScope !== undefined) {
    const { loArr: pLo, hiArr: pHi, outLo: pOutLo, outHi: pOutHi } = partialPlacesScope;
    const words = within !== "text" ? matcher.uniqueWords : [];
    const tsQueries =
      within !== "names"
        ? matcher.uniqueSlots.map(k => pgTsSlotQueryOf(qWords[k]!, k === qWords.length - 1 && lastQIsPrefix, formPlan?.slots[k] ?? null))
        : [];
    const { sql, params } = buildPgPartialPlacesQuerySql({
      loArr: pLo,
      hiArr: pHi,
      outLo: pOutLo,
      outHi: pOutHi,
      includeNames: within !== "text",
      words,
      includeText: within !== "names",
      tsQueries,
    });
    const pRows = (await pg.unsafe(sql, params)) as Array<PgPlaceSeenRow & { text_mask: number }>;
    recordSearchWork(pRows.length);
    for (const raw of pRows) {
      const nr = normalizePlaceWithAt(raw);
      if (ID_NAMED_TYPES.has(nr.type)) continue;
      const entry = ensureEntry(nr);
      const tMask = Number(raw.text_mask) | 0;
      if (tMask !== 0) {
        entry.hitViaText = true;
        entry.textMask |= tMask;
      }
    }
  } else {
    if (within !== "text") {
      for (const row of candidates) {
        const m = getNameMask(row);
        if (m !== 0) ensureEntry(row);
      }
    }
    if (within !== "names" && candidates.length > 0) {
      const textIds = candidates.map(r => r.id);
      const qParams: unknown[] = [textIds];
      const maskTerms: string[] = [];
      for (let s = 0; s < matcher.uniqueSlots.length; s++) {
        const k = matcher.uniqueSlots[s]!;
        const isLast = k === qWords.length - 1 && lastQIsPrefix;
        const tsQ = pgTsSlotQueryOf(qWords[k]!, isLast, formPlan?.slots[k] ?? null);
        qParams.push(tsQ);
        maskTerms.push(`CASE WHEN tsv @@ $${qParams.length}::tsquery THEN ${1 << s} ELSE 0 END`);
      }
      const maskExpr = maskTerms.length > 0 ? maskTerms.join(" + ") : "0";
      const read = (await pg.unsafe(
        `SELECT id, (${maskExpr})::int AS text_mask FROM atom_text WHERE id = ANY($1::text[])`,
        qParams,
      )) as Array<{ id: string; text_mask: number }>;
      recordSearchWork(read.length);
      for (const r of read) {
        const tMask = Number(r.text_mask) | 0;
        if (tMask === 0) continue;
        const row = byId.get(r.id);
        if (!row) continue;
        const entry = ensureEntry(row);
        entry.hitViaText = true;
        entry.textMask |= tMask;
      }
    }
  }

  if (candMap.size === 0) return null;
  const eligible: PartialCandidate<PgPlaceSeenRow>[] = [];
  for (const entry of candMap.values()) {
    const kw = popcount8(entry.nameMask | entry.textMask);
    if (kw < needPartial) continue;
    entry.knownWords = kw;
    eligible.push(entry);
  }
  if (eligible.length === 0) return null;

  eligible.sort(comparePartialCandidate);
  const visibleCands = new Map<Id, PartialCandidate<PgPlaceSeenRow>>();
  await checkSorted(
    eligible,
    entry => entry.row,
    entry => {
      if (matchesFilters(entry.row)) visibleCands.set(entry.row.id, entry);
      else if (hasFilters) deps.incFilteredOut();
    },
    () => visibleCands.size >= FIND_READS,
  );
  const moreStop = deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost || visibleCands.size >= FIND_READS;
  return await finalizePgPartial(deps, visibleCands, moreStop);
}

// SR6, SR7, SR16, SC7: SQLite places-road zero-hit partial word fallback (`N >= 3`).
// Takes what it needs of the kernel as arguments; imports only types from ../kernel, so there is no cycle at run time.

import type { Atom, Found, FoundAtom, Id, JsonObject, SearchIn } from "../../../contract/model";
import type { EnglishFormPlan } from "../english";
import { ftsSlotQueryOf } from "../english";
import type { FindRankBudget, Place } from "../kernel";
import {
  compareNameHits,
  comparePartialCandidate,
  comparePartialTextHits,
  FIND_READS,
  isOwnPath,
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

export type SqlitePlaceSeenRow = Place & { updated_at: string };
export type SqliteSqlParams = Record<string, string | number>;
export type SqliteQueryHandle<R> = {
  get: (params: SqliteSqlParams) => R | null;
  getCount: (params: SqliteSqlParams) => number;
  all: (params: SqliteSqlParams) => R[];
};
export type SqliteTextRowMap = { id: string; row: number };
export type SqliteTextRowHit = { row: number };
export type SqlitePlaceText = {
  rowToId: Map<number, string>;
  rowNums: number[];
  rowNumsJson: string;
  textIdSet: Set<string>;
};

export interface SqlitePartialRow {
  id: string;
  doc: string;
  type: string;
}

export interface SqlitePartialDeps<R extends SqlitePartialRow> {
  prepare: <T>(sql: string) => SqliteQueryHandle<T>;
  stmts: {
    docBytesByIds: string;
    atomsByIds: string;
    findTextByRowsUnordered: string;
  };
  getRow: (id: Id) => R | undefined;
  loadedRows: Map<Id, R>;
  toAtom: (row: R) => Atom;
  searchPathsCached: (typeName: string) => SearchPath[];
  loadPlaceText: (ids: readonly string[]) => SqlitePlaceText | null;
  visible: (place: Place) => Promise<boolean>;
  matchesFilters: (row: SqlitePlaceSeenRow) => boolean;
  hasFilters: boolean;
  listLookAtMost: number;
  filteredOutMost: number;
  getHiddenAsked: () => number;
  getFilteredOut: () => number;
  incFilteredOut: () => number;
  taken: Set<Id>;
  rankBudget: FindRankBudget;
  within: SearchIn;
  own: Id | undefined;
  most: number;
  qWords: readonly string[];
  needPartial: number;
  lastQIsPrefix: boolean;
  formPlan: EnglishFormPlan | null;
}

/** Finalizes visible partial fallback candidates with bounded doc reads and local text ranking (SR6, SR16). */
export function finalizeSqlitePartial<R extends SqlitePartialRow>(
  deps: SqlitePartialDeps<R>,
  candMap: Map<Id, PartialCandidate<SqlitePlaceSeenRow>>,
  partialMore: boolean,
): Found {
  const { needPartial, within, own, most, qWords, formPlan, rankBudget, loadedRows, prepare, stmts, getRow, toAtom, searchPathsCached } = deps;
  if (candMap.size === 0) {
    return { atoms: [], more: partialMore };
  }
  const list = [...candMap.values()].sort(comparePartialCandidate);
  if (within === "names") {
    const kept = list.filter(c => c.nameHits >= needPartial);
    if (kept.length === 0) return { atoms: [], more: partialMore };
    kept.sort(
      (a, b) => b.nameHits - a.nameHits || compareNameHits(a.row, b.row, own),
    );
    const picked = kept.slice(0, most);
    const atoms: FoundAtom[] = picked.map(c => ({
      ...toAtom(loadedRows.get(c.row.id) ?? getRow(c.row.id)!),
      found: "name",
      matched: matchPartialNameIn(c.row.name, qWords),
    }));
    return { atoms, more: kept.length > most || partialMore, partial: true };
  }

  const candRows = list.slice(0, Math.max(0, rankBudget.docsLeft)).map(c => c.row);
  const bytesById = new Map<Id, number>();
  if (candRows.length > 0 && rankBudget.docsLeft > 0 && rankBudget.bytesLeft > 0) {
    const byteRows = prepare<{ id: Id; bytes: number }>(stmts.docBytesByIds).all({
      $ids: JSON.stringify(candRows.map(r => r.id)),
    });
    for (const br of byteRows) bytesById.set(br.id, br.bytes);
  }

  const ranked: Array<{ row: SqlitePlaceSeenRow; found: "name" | "text" } & PartialRankedPlace> = [];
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
    const wholeRows = prepare<R>(stmts.atomsByIds).all({ $ids: JSON.stringify(missingLoad) });
    for (const wr of wholeRows) loadedRows.set(wr.id, wr);
  }
  for (const c of list) {
    if (toReadSet.has(c.row.id)) {
      const rawRow = loadedRows.get(c.row.id);
      if (rawRow) {
        const parsed = JSON.parse(rawRow.doc) as JsonObject;
        const sc = scorePartialMatch(
          parsed,
          c.row.name,
          searchPathsCached(c.row.type),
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
  const atoms: FoundAtom[] = picked.map(r => ({
    ...toAtom(loadedRows.get(r.row.id) ?? getRow(r.row.id)!),
    found: r.found,
    matched: r.found === "name" ? matchPartialNameIn(r.row.name, qWords) : [],
  }));
  return { atoms, more: ranked.length > most || partialMore || budgetExceeded, partial: true };
}

/** Runs SQLite zero-hit partial word fallback over places-road candidates, returning null when no candidate qualifies. */
export async function runSqlitePartialFallback<R extends SqlitePartialRow>(
  deps: SqlitePartialDeps<R>,
  candidates: SqlitePlaceSeenRow[],
  idxById: Map<Id, number>,
): Promise<Found | null> {
  const { within, qWords, lastQIsPrefix, formPlan, needPartial, own, prepare, stmts, loadPlaceText, visible, matchesFilters, hasFilters, taken, listLookAtMost, filteredOutMost } = deps;
  const n = candidates.length;
  const matcher = compilePartialNameMatcher(qWords);
  const nameMasks = new Uint8Array(n);
  const textMasks = new Uint8Array(n);
  const hitText = new Uint8Array(n);

  if (within !== "text") {
    for (let i = 0; i < n; i++) {
      nameMasks[i] = matcher.nameMaskOf(candidates[i]!.name);
    }
  }
  if (within !== "names" && n > 0) {
    const placeText = loadPlaceText(candidates.map(r => r.id));
    if (placeText !== null) {
      const { rowToId, rowNumsJson } = placeText;
      const rowToIdx = new Map<number, number>();
      for (const [rn, id] of rowToId) {
        const idx = idxById.get(id);
        if (idx !== undefined) rowToIdx.set(rn, idx);
      }
      const stmt = prepare<SqliteTextRowHit>(stmts.findTextByRowsUnordered);
      for (let s = 0; s < matcher.uniqueSlots.length; s++) {
        const k = matcher.uniqueSlots[s]!;
        const bit = 1 << s;
        const isLast = k === qWords.length - 1 && lastQIsPrefix;
        const slot = formPlan?.slots[k] ?? null;
        const read = stmt.all({
          $rows: rowNumsJson,
          $q: ftsSlotQueryOf(qWords[k]!, isLast, slot),
        });
        for (const { row: rowNum } of read) {
          const idx = rowToIdx.get(rowNum);
          if (idx === undefined) continue;
          hitText[idx] = 1;
          textMasks[idx] = textMasks[idx]! | bit;
        }
      }
    }
  }

  const buckets: number[][] = Array.from({ length: 9 }, () => []);
  const checkOwn = own !== undefined;
  const nameHitsArr = within !== "text" ? new Uint8Array(n) : null;
  const ownFlags = checkOwn ? new Uint8Array(n) : null;
  let eligibleCount = 0;
  for (let i = 0; i < n; i++) {
    const nm = nameMasks[i]!;
    const tm = textMasks[i]!;
    const kw = popcount8(nm | tm);
    if (kw < needPartial) continue;
    if (nameHitsArr !== null) nameHitsArr[i] = popcount8(nm);
    if (ownFlags !== null && isOwnPath(candidates[i]!.path, own)) ownFlags[i] = 1;
    buckets[kw]!.push(i);
    eligibleCount++;
  }
  if (eligibleCount === 0) return null;

  const visibleCands = new Map<Id, PartialCandidate<SqlitePlaceSeenRow>>();
  const cmpIdx = (a: number, b: number) => {
    if (ownFlags !== null && ownFlags[a] !== ownFlags[b]) return ownFlags[b]! - ownFlags[a]!;
    if (nameHitsArr !== null && nameHitsArr[b] !== nameHitsArr[a]) return nameHitsArr[b]! - nameHitsArr[a]!;
    const hta = hitText[a]!;
    const htb = hitText[b]!;
    if (htb !== hta) return htb - hta;
    const ra = candidates[a]!;
    const rb = candidates[b]!;
    if (ra.updated_at !== rb.updated_at) return ra.updated_at < rb.updated_at ? 1 : -1;
    return ra.id < rb.id ? -1 : ra.id > rb.id ? 1 : 0;
  };
  outer: for (let kw = 8; kw >= needPartial; kw--) {
    const bucket = buckets[kw]!;
    if (bucket.length === 0) continue;
    if (bucket.length > 1) bucket.sort(cmpIdx);
    for (const idx of bucket) {
      if (deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost || visibleCands.size >= FIND_READS) break outer;
      const row = candidates[idx]!;
      if (taken.has(row.id)) continue;
      taken.add(row.id);
      if (await visible(row)) {
        if (matchesFilters(row)) {
          const nm = nameMasks[idx]!;
          visibleCands.set(row.id, {
            row,
            own: ownFlags !== null && ownFlags[idx] === 1,
            nameMask: nm,
            textMask: textMasks[idx]!,
            knownWords: kw,
            nameHits: nameHitsArr !== null ? nameHitsArr[idx]! : 0,
            hitViaText: hitText[idx] === 1,
          });
        } else if (hasFilters && deps.incFilteredOut() >= filteredOutMost) {
          break outer;
        }
      }
    }
  }
  const moreStop = deps.getHiddenAsked() >= listLookAtMost || deps.getFilteredOut() >= filteredOutMost || visibleCands.size >= FIND_READS;
  return finalizeSqlitePartial(deps, visibleCands, moreStop);
}

// SM1, SM2c, SM3, SM5a, SR11, SR12, SR16, SR17: SQLite any-of content-word passage search for `ask`.
// Takes what it needs of the kernel via `SqliteSearchHost`; imports only types from ../kernel.

import { AtomError, PAGE_LIMIT, type Id, type JsonObject } from "../../../contract/model";
import { sortKey } from "../../shared/sort-key";
import {
  ASK_LIMIT_DEFAULT,
  ASK_LIMIT_MAX,
  ASK_PER_WORD_LIMIT,
  ASK_QUESTION_MAX_CP,
  extractAskWordPlan,
  rankAskWordPassages,
  type AskScope,
  type AskWordCandidateDoc,
  type AskWordSearchResult,
} from "../ask-words";
import { fold, ID_NAMED_TYPES, normalizeNameSep, strip, wordsOf } from "../fold";
import type { FindFilters, FindPlace, Place } from "../kernel";
import { below, SEPARATOR, text } from "../rules";
import { drawSearchBudget, FIND_READS, parseStrictIsoTimestamp, searchBounds, subtractPathSpans } from "../search-rank";
import { popcount8, type SearchPath } from "../text";
import type { SqliteSearchHost } from "./sqlite";
import type { SqlitePartialRow, SqlitePlaceSeenRow, SqliteQueryHandle } from "./sqlite-partial";
import { sqlitePlacesSql, SQLITE_SEARCH_OUT } from "./sqlite-places";

const ID_NAMED_SQL = [...ID_NAMED_TYPES].map(t => `'${t}'`).join(", ");
const SQLITE_ASK_NOT_ID_NAMED = `a.type not in (${ID_NAMED_SQL})`;
const SQLITE_ASK_NAME_KEY_EVERYWHERE_SQL = `select k.id from name_key k cross join atom a on a.id = k.id where k.word = $word and k.key = $key and ${SQLITE_ASK_NOT_ID_NAMED} and ${SQLITE_SEARCH_OUT} limit $limit`;
const SQLITE_ASK_NAME_KEY_SCOPED_SQL = `with _sp(lo, hi) as materialized (select value->>0, value->>1 from json_each($spans)) select k.id from name_key k cross join atom a on a.id = k.id where k.word = $word and k.key = $key and ${SQLITE_ASK_NOT_ID_NAMED} and exists (select 1 from _sp p where a.path >= p.lo and a.path < p.hi) and ${SQLITE_SEARCH_OUT} limit $limit`;
const SQLITE_ASK_NAME_KEY_RANGE_EVERYWHERE_SQL = `select k.id from name_key k cross join atom a on a.id = k.id where k.word in (2, 3) and k.key >= $lo and k.key < $hi and ${SQLITE_ASK_NOT_ID_NAMED} and ${SQLITE_SEARCH_OUT} limit $limit`;
const SQLITE_ASK_NAME_KEY_RANGE_SCOPED_SQL = `with _sp(lo, hi) as materialized (select value->>0, value->>1 from json_each($spans)) select k.id from name_key k cross join atom a on a.id = k.id where k.word in (2, 3) and k.key >= $lo and k.key < $hi and ${SQLITE_ASK_NOT_ID_NAMED} and exists (select 1 from _sp p where a.path >= p.lo and a.path < p.hi) and ${SQLITE_SEARCH_OUT} limit $limit`;
const SQLITE_ASK_TEXT_EVERYWHERE_SQL = `select r.id from atom_text t cross join atom_text_row r indexed by atom_ix_text_row on r.row = t.rowid cross join atom a on a.id = r.id where atom_text match $q and ${SQLITE_ASK_NOT_ID_NAMED} and ${SQLITE_SEARCH_OUT} order by t.rowid desc limit $limit`;
const SQLITE_ASK_TEXT_SCOPED_SQL = `with _sp(lo, hi) as materialized (select value->>0, value->>1 from json_each($spans)) select r.id from atom_text t cross join atom_text_row r indexed by atom_ix_text_row on r.row = t.rowid cross join atom a on a.id = r.id where atom_text match $q and ${SQLITE_ASK_NOT_ID_NAMED} and exists (select 1 from _sp p where a.path >= p.lo and a.path < p.hi) and ${SQLITE_SEARCH_OUT} order by t.rowid desc limit $limit`;
const SQLITE_ASK_NAME_EVERYWHERE_SQL = `select r.id from name_text t cross join name_row r indexed by atom_ix_name_row on r.row = t.rowid cross join atom a on a.id = r.id where name_text match $q and ${SQLITE_ASK_NOT_ID_NAMED} and ${SQLITE_SEARCH_OUT} limit $limit`;
const SQLITE_ASK_NAME_SCOPED_SQL = `with _sp(lo, hi) as materialized (select value->>0, value->>1 from json_each($spans)) select r.id from name_text t cross join name_row r indexed by atom_ix_name_row on r.row = t.rowid cross join atom a on a.id = r.id where name_text match $q and ${SQLITE_ASK_NOT_ID_NAMED} and exists (select 1 from _sp p where a.path >= p.lo and a.path < p.hi) and ${SQLITE_SEARCH_OUT} limit $limit`;
const SQLITE_ASK_SEEN_BY_IDS_SQL = `select id, parent_id, path, name, type, system, updated_at from atom where id in (select value from json_each($ids))`;
const SQLITE_METADATA_BATCH_SIZE = 1_000;
const INTERSECTION_PAIR_CAP = 6;

function popcount16(mask: number): number {
  return popcount8(mask & 0xff) + popcount8((mask >>> 8) & 0xff);
}

/** Runs SQLite `askWordSearchAs`: SR11/SR12 places/index road split + drawn bounds + any-of BM25 passages. */
export async function askWordSearchAsSqlite<R extends SqlitePartialRow, Who>(
  host: SqliteSearchHost<R, Who>,
  user_id: Id,
  permission: string,
  question: string,
  options?: {
    readonly limit?: number;
    readonly also?: (place: Place) => boolean | Promise<boolean>;
    readonly from?: Id;
    readonly place?: FindPlace;
    readonly filters?: FindFilters;
  },
): Promise<AskWordSearchResult> {
  const user = text(user_id, "user_id");
  if (typeof question !== "string") throw new AtomError("input.invalid", "question: what is asked");
  const trimmed = question.trim();
  const cpLen = [...trimmed].length;
  if (cpLen === 0 || cpLen > ASK_QUESTION_MAX_CP) {
    throw new AtomError("input.invalid", `question: 1 to ${ASK_QUESTION_MAX_CP} characters`);
  }
  const limit = host.whole(options?.limit, ASK_LIMIT_DEFAULT, 1, ASK_LIMIT_MAX, "limit");
  const filterType = options?.filters?.type !== undefined ? text(options.filters.type, "type") : undefined;
  const filterUpdatedSince =
    options?.filters?.updatedSince !== undefined ? parseStrictIsoTimestamp(options.filters.updatedSince) : null;
  if (options?.filters?.updatedSince !== undefined && filterUpdatedSince === null) {
    throw new AtomError("input.invalid", "updated_since: invalid ISO-8601 timestamp");
  }
  if (!trimmed.isWellFormed()) return { hits: [], more: false };
  if (filterType !== undefined && ID_NAMED_TYPES.has(filterType)) return { hits: [], more: false };

  const plan = extractAskWordPlan(trimmed);
  if (plan.slots.length === 0) return { hits: [], more: false };

  const who = host.who();
  if (!who) return { hits: [], more: false };
  const ask = host.asker(permission);
  const also = options?.also;
  const own = options?.from === undefined ? undefined : text(options.from, "from");
  const place = options?.place;

  // Drawn bounds matching `atom_search` (`SR12`/`SR16`): never expose a fixed public cap oracle.
  const perWordCap = drawSearchBudget(ASK_PER_WORD_LIMIT, null, user, "ask", plan.contentWords);
  const listLookAtMost = drawSearchBudget(
    host.listLookAtMost,
    searchBounds.matchesMost !== null ? host.listLookAtMost : null,
    user,
    "ask_hidden",
    plan.contentWords,
  );

  const hasFilters = filterType !== undefined || filterUpdatedSince !== null;
  const matchesFilters = (row: SqlitePlaceSeenRow): boolean =>
    (filterType === undefined || row.type === filterType) &&
    (filterUpdatedSince === null || row.updated_at >= filterUpdatedSince);

  const listed = host.listed();
  const secretIds: Id[] = [];
  const secretCuts: [string, string][] = [];
  for (const folder of listed) {
    const sp = host.placeByUrn(folder);
    if (sp) {
      secretIds.push(sp.id);
      const sub = below(sp.path);
      secretCuts.push([sp.path, sp.path + "\u0001"], [sub.lower, sub.upper]);
    }
  }
  const secretIdSet = new Set(secretIds);
  const inSecretCut = (path: string): boolean => secretCuts.some(([lo, hi]) => path >= lo && path < hi);

  let boundPlaces: Place[] | null = null;
  let boundPlaceIds: ReadonlySet<Id> | null = null;
  const exactPlaces = place !== undefined && "places" in place && place.places !== undefined && place.exact === true;
  if (place !== undefined && "places" in place && place.places !== undefined) {
    const fetched: Place[] = [];
    const seenReq = new Set<Id>();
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
        if (!kept.some(k => p.path === k.path || p.path.startsWith(k.path + SEPARATOR))) kept.push(p);
      }
      boundPlaces = kept;
    }
    if (boundPlaces.length === 0) return { hits: [], more: false };
    boundPlaceIds = new Set(boundPlaces.map(p => p.id));
  }

  let scopeRange: { lower: string; upper: string; mode: "under" | "outside" } | null = null;
  if (place !== undefined) {
    if ("under" in place) {
      if (exactPlaces) return { hits: [], more: false };
      const sp = host.place(text(place.under, "under"));
      if (!sp) return { hits: [], more: false };
      if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
        return { hits: [], more: false };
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
  const matchesBound = (p: Place): boolean => {
    if (boundPlaceIds === null) return true;
    if (exactPlaces) return boundPlaceIds.has(p.id);
    return boundPlaces!.some(b => p.path === b.path || p.path.startsWith(b.path + SEPARATOR));
  };

  // Strict no-op when `ws === null` (all read paths — never starts or waits for a write).
  host.flushPendingTexts();

  const may = new Map<Id, boolean>();
  const ancestorNames = new Map<Id, string>();
  const rootListCache = new Map<Id, Id | null>();
  let hiddenAsked = 0;
  const visible = async (p: Place): Promise<boolean> => {
    if (secretIdSet.has(p.id) || inSecretCut(p.path)) return false;
    const known = may.get(p.id);
    if (known !== undefined) return known;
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
      let ok = may.get(id);
      if (ok === undefined) {
        const at = id === p.id ? p : host.place(id);
        const list = at
          ? !at.path.includes(SEPARATOR) && rootListCache.has(at.id)
            ? rootListCache.get(at.id)!
            : host.governing(who, at.path)
          : null;
        const permId = at ? ask(at) : null;
        ok =
          at !== null &&
          at !== undefined &&
          list !== null &&
          permId !== null &&
          host.holds(who, list, user, permId) === true;
        if (ok && also !== undefined) {
          const extra = also(at!);
          ok = extra instanceof Promise ? await extra : extra;
        }
        if (ok && at) ancestorNames.set(at.id, at.name);
        if (!ok) hiddenAsked++;
        may.set(id, ok);
      }
      if (!ok) {
        holds = false;
        break;
      }
    }
    may.set(p.id, holds);
    return holds;
  };

  // Discover readable roots (mirroring `sqlite.ts:295-350`) so closed roots never consume budget.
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
      if (readableTops.length === 0) return { hits: [], more: false };
    }
  }
  // Reset closed-root count before Fast Path A and the places/index split (SR11).
  hiddenAsked = 0;

  const stmtCache = new Map<string, SqliteQueryHandle<unknown>>();
  const prepare = <T,>(sql: string): SqliteQueryHandle<T> => {
    let h = stmtCache.get(sql);
    if (!h) {
      const s = host.db.query(sql);
      h = {
        get: p => s.get(p),
        getCount: p => ((s.get(p) as { n?: number } | null)?.n ?? 0),
        all: p => s.all(p),
      };
      stmtCache.set(sql, h);
    }
    return h as SqliteQueryHandle<T>;
  };

  const loadSeenBatch = (ids: readonly Id[]): SqlitePlaceSeenRow[] => {
    if (ids.length === 0) return [];
    const seenStmt = prepare<SqlitePlaceSeenRow>(SQLITE_ASK_SEEN_BY_IDS_SQL);
    const out: SqlitePlaceSeenRow[] = [];
    for (let i = 0; i < ids.length; i += SQLITE_METADATA_BATCH_SIZE) {
      const chunk = ids.slice(i, i + SQLITE_METADATA_BATCH_SIZE);
      for (const row of seenStmt.all({ $ids: JSON.stringify(chunk) })) out.push(row);
    }
    return out;
  };

  const formToSlotMask = new Map<string, number>();
  for (let i = 0; i < plan.slots.length; i++) {
    const bit = 1 << i;
    for (const f of plan.slots[i]!.forms) {
      formToSlotMask.set(f, (formToSlotMask.get(f) ?? 0) | bit);
    }
  }
  const addNameBits = (name: string, baseMask: number): number => {
    let mask = baseMask;
    for (const t of wordsOf(strip(name))) {
      const b = formToSlotMask.get(t);
      if (b !== undefined) mask |= b;
    }
    return mask;
  };

  const lookupBodySlotsForIds = (ids: readonly Id[], slotIdxs: readonly number[]): Map<Id, number> => {
    const bodyMask = new Map<Id, number>();
    if (ids.length === 0 || slotIdxs.length === 0) return bodyMask;
    // Match `sqlite-places.ts:162`: read ALL `rowNums` once so FTS5 runs once per slot, never per 1k chunk.
    const textMapRows = prepare<{ id: Id; row: number }>(host.stmts.atomTextRowsByIds).all({
      $ids: JSON.stringify(ids),
    });
    if (textMapRows.length === 0) return bodyMask;
    const rowToId = new Map<number, Id>();
    const rowNums: number[] = [];
    for (const tr of textMapRows) {
      rowToId.set(tr.row, tr.id);
      rowNums.push(tr.row);
    }
    const rowNumsJson = JSON.stringify(rowNums);
    const bodyStmt = prepare<{ row: number }>(host.stmts.findTextByRowsUnordered);
    for (const i of slotIdxs) {
      const bit = 1 << i;
      const hits = bodyStmt.all({ $rows: rowNumsJson, $q: plan.slots[i]!.ftsQuery });
      for (const h of hits) {
        const id = rowToId.get(h.row);
        if (id !== undefined) bodyMask.set(id, (bodyMask.get(id) ?? 0) | bit);
      }
    }
    return bodyMask;
  };

  interface CandMeta {
    readonly row: SqlitePlaceSeenRow;
    readonly nameEquals: boolean;
    readonly wordCount: number;
  }

  const finalizeMetas = async (metas: CandMeta[], truncatedStart: boolean): Promise<AskWordSearchResult> => {
    let truncated = truncatedStart;
    if (metas.length === 0) return { hits: [], more: truncated };

    metas.sort((a, b) => {
      if (a.nameEquals !== b.nameEquals) return a.nameEquals ? -1 : 1;
      if (b.wordCount !== a.wordCount) return b.wordCount - a.wordCount;
      if (a.row.updated_at < b.row.updated_at) return 1;
      if (a.row.updated_at > b.row.updated_at) return -1;
      return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
    });

    // Visibility + filter + bounded doc budget (`RANK_DOCS_MOST = 100`, `RANK_BYTES_MOST = 2 MiB`).
    const filteredOutMost = searchBounds.filteredOutMost;
    let filteredOut = 0;
    let docsLeft = searchBounds.rankDocsMost;
    let bytesLeft = searchBounds.rankBytesMost;
    const visibleMetas: CandMeta[] = [];

    for (const m of metas) {
      if (hiddenAsked >= listLookAtMost || filteredOut >= filteredOutMost) {
        truncated = true;
        break;
      }
      if (visibleMetas.length >= docsLeft) {
        truncated = true;
        break;
      }
      if (!(await visible(m.row))) continue;
      if (hasFilters && !matchesFilters(m.row)) {
        filteredOut++;
        continue;
      }
      visibleMetas.push(m);
    }

    if (visibleMetas.length === 0) return { hits: [], more: truncated };

    const bytesById = new Map<Id, number>();
    const byteRows = prepare<{ id: Id; bytes: number }>(host.stmts.docBytesByIds).all({
      $ids: JSON.stringify(visibleMetas.map(m => m.row.id)),
    });
    for (const br of byteRows) bytesById.set(br.id, br.bytes);

    const toRead: CandMeta[] = [];
    for (const m of visibleMetas) {
      const b = bytesById.get(m.row.id);
      if (b === undefined) continue;
      if (docsLeft <= 0 || b > bytesLeft) {
        truncated = true;
        break;
      }
      docsLeft--;
      bytesLeft -= b;
      toRead.push(m);
    }

    if (toRead.length === 0) return { hits: [], more: truncated };

    const pathsCache = new Map<string, SearchPath[]>();
    const pathsFor = (typeName: string): SearchPath[] => {
      let p = pathsCache.get(typeName);
      if (p === undefined) {
        p = host.searchPathsOf(typeName);
        pathsCache.set(typeName, p);
      }
      return p;
    };

    const docRows = prepare<SqlitePartialRow>(host.stmts.atomsByIds).all({
      $ids: JSON.stringify(toRead.map(m => m.row.id)),
    });
    const docById = new Map<Id, SqlitePartialRow>();
    for (const r of docRows) docById.set(r.id, r);

    const docs: AskWordCandidateDoc[] = [];
    for (const m of toRead) {
      const full = docById.get(m.row.id);
      if (!full) continue;
      let parsed: JsonObject;
      try {
        const v: unknown = JSON.parse(full.doc);
        if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
        parsed = v as JsonObject;
      } catch {
        continue;
      }
      docs.push({
        id: m.row.id,
        path: m.row.path.split(SEPARATOR),
        name: m.row.name,
        type: m.row.type,
        updated_at: m.row.updated_at,
        doc: parsed,
        paths: pathsFor(m.row.type),
        nameEqualsQuestion: m.nameEquals,
      });
    }

    const hits = rankAskWordPassages(docs, plan, { limit });
    return { hits, more: truncated, ancestorNames };
  };

  const runPlacesRows = async (rows: SqlitePlaceSeenRow[]): Promise<AskWordSearchResult> => {
    const filtered = rows.filter(r => !ID_NAMED_TYPES.has(r.type) && !secretIdSet.has(r.id) && !inSecretCut(r.path) && matchesBound(r) && matchesPlace(r.path));
    if (filtered.length === 0) return { hits: [], more: false };
    const allSlotIdxs = plan.slots.map((_, i) => i);
    const bodyMask = lookupBodySlotsForIds(filtered.map(r => r.id), allSlotIdxs);
    const metas: CandMeta[] = [];
    for (const row of filtered) {
      const nameEquals =
        plan.checkExactName &&
        (fold(row.name.trim()) === plan.foldedQuestion || strip(row.name.trim()) === plan.strippedQuestion);
      const fullMask = addNameBits(row.name, bodyMask.get(row.id) ?? 0);
      if (!nameEquals && fullMask === 0) continue;
      metas.push({ row, nameEquals, wordCount: popcount16(fullMask) });
    }
    return await finalizeMetas(metas, false);
  };

  // Compute readable path spans (mirroring `sqlite.ts:505-555`).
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
  if (!everywhere && spans.length === 0) return { hits: [], more: false };

  const spansJson = JSON.stringify(spans);
  const outLo = scopeRange?.mode === "outside" ? scopeRange.lower : "";
  const outHi = scopeRange?.mode === "outside" ? scopeRange.upper : "";
  const placesCap = searchBounds.placesMost;
  const size = everywhere
    ? Infinity
    : prepare<{ n: number }>(sqlitePlacesSql.countPlaces()).getCount({ $spans: spansJson, $n: placesCap + 1 });
  if (!everywhere && size === 0) return { hits: [], more: false };

  // Road 1 — Places road (`<= 20,000` places): zero per-word cap, exact SR16 hidden invariance.
  if (!everywhere && size <= placesCap) {
    const all = prepare<SqlitePlaceSeenRow>(sqlitePlacesSql.scanPlaces()).all({
      $spans: spansJson,
      $outLo: outLo,
      $outHi: outHi,
    });
    return await runPlacesRows(all);
  }

  // Road 2 — Fast Path A (large folder hiding most descendants, leaving `<= FIND_READS = 1,000` visible).
  const ownAt = own === undefined || secretIdSet.has(own) ? null : host.place(own);
  if (scopeRange !== null && scopeRange.mode === "under") {
    const underId = (place as { under: Id }).under;
    const includeOwn =
      boundPlaces === null &&
      ownAt !== null &&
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
      const seenNarrow = new Set<Id>();
      const narrowIds: Id[] = [];
      for (const raw of belowUnder) {
        if (seenNarrow.has(raw.id)) continue;
        seenNarrow.add(raw.id);
        narrowIds.push(raw.id);
      }
      return await runPlacesRows(loadSeenBatch(narrowIds));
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
      const seenNarrow = new Set<Id>();
      const narrowIds: Id[] = [];
      for (const raw of [...scanTops, ...scan.places]) {
        if (seenNarrow.has(raw.id) || ID_NAMED_TYPES.has(raw.type) || !matchesPlace(raw.path)) continue;
        seenNarrow.add(raw.id);
        narrowIds.push(raw.id);
      }
      return await runPlacesRows(loadSeenBatch(narrowIds));
    }
  }

  // Road 3 — Index road scoped to `spans` (when `!everywhere`) and `outLo`/`outHi`.
  const candMask = new Map<Id, number>();
  const exactNameIds = new Set<Id>();
  let truncated = false;
  const addCand = (id: Id, bit: number) => {
    candMask.set(id, (candMask.get(id) ?? 0) | bit);
  };
  const scopeParams: Record<string, string | number> = everywhere
    ? { $outLo: outLo, $outHi: outHi }
    : { $spans: spansJson, $outLo: outLo, $outHi: outHi };

  // 1. Exact name match (up to 100 cp). Always query both `word = 0` (folded) and `word = 2`
  //    (accent-stripped) so accented names like "Café" match unaccented "cafe" where
  //    `foldedKey === strippedKey`.
  if (plan.checkExactName) {
    const keyStmt = prepare<{ id: Id }>(everywhere ? SQLITE_ASK_NAME_KEY_EVERYWHERE_SQL : SQLITE_ASK_NAME_KEY_SCOPED_SQL);
    const foldedKey = normalizeNameSep(plan.foldedQuestion);
    const strippedKey = normalizeNameSep(plan.strippedQuestion);
    const foldRows = keyStmt.all({ ...scopeParams, $word: 0, $key: foldedKey, $limit: 201 });
    if (foldRows.length > 200) truncated = true;
    for (let j = 0; j < Math.min(foldRows.length, 200); j++) exactNameIds.add(foldRows[j]!.id);
    const stripRows = keyStmt.all({ ...scopeParams, $word: 2, $key: strippedKey, $limit: 201 });
    if (stripRows.length > 200) truncated = true;
    for (let j = 0; j < Math.min(stripRows.length, 200); j++) exactNameIds.add(stripRows[j]!.id);
  }

  // 2. Per-slot FTS5 posting lookup (`ORDER BY t.rowid DESC` is native and cheap in FTS5,
  //    so a single common word returns newest-first!). Track slots that exceeded `perWordCap`.
  //    For name candidates, insert bit `0` so `addNameBits(row.name, mask)` computes exact
  //    whole-word bits without substring inflation ("cat" inside "education").
  const textStmt = prepare<{ id: Id }>(everywhere ? SQLITE_ASK_TEXT_EVERYWHERE_SQL : SQLITE_ASK_TEXT_SCOPED_SQL);
  const nameStmt = prepare<{ id: Id }>(everywhere ? SQLITE_ASK_NAME_EVERYWHERE_SQL : SQLITE_ASK_NAME_SCOPED_SQL);
  const nameRangeStmt = prepare<{ id: Id }>(
    everywhere ? SQLITE_ASK_NAME_KEY_RANGE_EVERYWHERE_SQL : SQLITE_ASK_NAME_KEY_RANGE_SCOPED_SQL,
  );
  const overCapSlots: number[] = [];

  for (let index = 0; index < plan.slots.length; index++) {
    const slot = plan.slots[index]!;
    const bit = 1 << index;
    const rows = textStmt.all({ ...scopeParams, $q: slot.ftsQuery, $limit: perWordCap + 1 });
    const overCap = rows.length > perWordCap;
    if (overCap) {
      truncated = true;
      overCapSlots.push(index);
    }
    const take = overCap ? perWordCap : rows.length;
    for (let j = 0; j < take; j++) addCand(rows[j]!.id, bit);

    // Split expanded forms into trigram-capable (`>= 3` cp -> FTS5 `name_text`) and short
    // (`< 3` cp -> `name_key` range lookup, since FTS5 trigram returns 0 rows for `< 3` cp).
    const longForms: string[] = [];
    const shortForms: string[] = [];
    for (const f of slot.forms) {
      if (f.length === 0) continue;
      if ([...f].length >= 3) longForms.push(f);
      else shortForms.push(f);
    }
    if (longForms.length > 0) {
      const nameExpr = longForms.map(f => `"${f.replaceAll('"', '""')}"`).join(" OR ");
      const nameRows = nameStmt.all({ ...scopeParams, $q: `plain : (${nameExpr})`, $limit: perWordCap + 1 });
      const nameOverCap = nameRows.length > perWordCap;
      if (nameOverCap) truncated = true;
      const nameTake = nameOverCap ? perWordCap : nameRows.length;
      for (let j = 0; j < nameTake; j++) addCand(nameRows[j]!.id, 0);
    }
    for (const sf of shortForms) {
      const rangeRows = nameRangeStmt.all({ ...scopeParams, $lo: sf, $hi: sf + "\uffff", $limit: perWordCap + 1 });
      const rOver = rangeRows.length > perWordCap;
      if (rOver) truncated = true;
      const rTake = rOver ? perWordCap : rangeRows.length;
      for (let j = 0; j < rTake; j++) addCand(rangeRows[j]!.id, 0);
    }
  }

  // 3. All-common intersection (1a): when 2+ slots exceeded `perWordCap`, query them TOGETHER
  //    (`a AND b AND c`), falling back to pairs if the full intersection is empty.
  if (overCapSlots.length >= 2) {
    const allQ = overCapSlots.map(i => plan.slots[i]!.ftsQuery).join(" AND ");
    let allMask = 0;
    for (const i of overCapSlots) allMask |= 1 << i;
    const interRows = textStmt.all({ ...scopeParams, $q: allQ, $limit: perWordCap });
    for (const r of interRows) addCand(r.id, allMask);

    if (interRows.length === 0 && overCapSlots.length >= 3) {
      const capSlots = overCapSlots.slice(0, INTERSECTION_PAIR_CAP);
      for (let a = 0; a < capSlots.length; a++) {
        for (let b = a + 1; b < capSlots.length; b++) {
          const ia = capSlots[a]!;
          const ib = capSlots[b]!;
          const pairRows = textStmt.all({
            ...scopeParams,
            $q: `${plan.slots[ia]!.ftsQuery} AND ${plan.slots[ib]!.ftsQuery}`,
            $limit: perWordCap,
          });
          const pairMask = (1 << ia) | (1 << ib);
          for (const r of pairRows) addCand(r.id, pairMask);
        }
      }
    }
  }

  // 4. Cut-word re-check (1b): for gathered candidates missing any bit in `overCapSlots`,
  //    re-check the cut words ONLY against those candidates so `wordCount` is exact.
  if (overCapSlots.length > 0 && candMask.size > 0) {
    let requiredMask = 0;
    for (const i of overCapSlots) requiredMask |= 1 << i;
    const needRecheck: Id[] = [];
    for (const [id, mask] of candMask) {
      if ((mask & requiredMask) !== requiredMask) needRecheck.push(id);
    }
    if (needRecheck.length > 0) {
      const recheckMask = lookupBodySlotsForIds(needRecheck, overCapSlots);
      for (const [id, extraMask] of recheckMask) addCand(id, extraMask);
    }
  }

  for (const id of exactNameIds) {
    if (!candMask.has(id)) candMask.set(id, 0);
  }
  if (candMask.size === 0) return { hits: [], more: truncated };

  // 5. Batch-load metadata for candidates and sort strictly by
  //    (nameEqualsQuestion DESC, distinct matched question words DESC, updated_at DESC, id ASC).
  const seenRows = loadSeenBatch([...candMask.keys()]);
  const metas: CandMeta[] = [];
  for (const row of seenRows) {
    if (ID_NAMED_TYPES.has(row.type) || secretIdSet.has(row.id) || inSecretCut(row.path)) continue;
    if (!matchesBound(row) || !matchesPlace(row.path)) continue;
    const mask = candMask.get(row.id) ?? 0;
    const nameEquals =
      exactNameIds.has(row.id) &&
      (fold(row.name.trim()) === plan.foldedQuestion || strip(row.name.trim()) === plan.strippedQuestion);
    const fullMask = addNameBits(row.name, mask);
    // Drop substring-only `name_text` candidates that matched no real word boundary.
    if (!nameEquals && fullMask === 0) continue;
    metas.push({ row, nameEquals, wordCount: popcount16(fullMask) });
  }

  return await finalizeMetas(metas, truncated);
}

/**
 * Resolves the caller's readable `spans`, `outRange`, and narrow-road `narrowIds` (`<= PLACES_MOST`)
 * for `ask` meaning scanning (`SM7`) and caller-scoped `catching_up` (`SM8a`).
 */
export async function askScopeOfSqlite<R extends SqlitePartialRow, Who>(
  host: SqliteSearchHost<R, Who>,
  user_id: Id,
  permission: string,
  options?: {
    readonly also?: (place: Place) => boolean | Promise<boolean>;
    readonly from?: Id;
    readonly place?: FindPlace;
  },
): Promise<AskScope> {
  const user = text(user_id, "user_id");
  const who = host.who();
  if (!who) return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
  const ask = host.asker(permission);
  const also = options?.also;
  const own = options?.from === undefined ? undefined : text(options.from, "from");
  const place = options?.place;

  const listed = host.listed();
  const secretIds: Id[] = [];
  const secretCuts: [string, string][] = [];
  for (const folder of listed) {
    const sp = host.placeByUrn(folder);
    if (sp) {
      secretIds.push(sp.id);
      const sub = below(sp.path);
      secretCuts.push([sp.path, sp.path + "\u0001"], [sub.lower, sub.upper]);
    }
  }
  const secretIdSet = new Set(secretIds);
  const inSecretCut = (path: string): boolean => secretCuts.some(([lo, hi]) => path >= lo && path < hi);

  let boundPlaces: Place[] | null = null;
  let boundPlaceIds: ReadonlySet<Id> | null = null;
  const exactPlaces = place !== undefined && "places" in place && place.places !== undefined && place.exact === true;
  if (place !== undefined && "places" in place && place.places !== undefined) {
    const fetched: Place[] = [];
    const seenReq = new Set<Id>();
    for (const rawId of place.places) {
      const cleanId = text(rawId, "places");
      if (seenReq.has(cleanId)) continue;
      seenReq.add(cleanId);
      const fp = host.place(cleanId);
      if (fp && !secretIdSet.has(fp.id) && !inSecretCut(fp.path)) fetched.push(fp);
    }
    if (exactPlaces) {
      boundPlaces = fetched;
    } else {
      fetched.sort((a, b) => a.path.length - b.path.length);
      const kept: Place[] = [];
      for (const p of fetched) {
        if (!kept.some(k => p.path === k.path || p.path.startsWith(k.path + SEPARATOR))) kept.push(p);
      }
      boundPlaces = kept;
    }
    if (boundPlaces.length === 0) return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
    boundPlaceIds = new Set(boundPlaces.map(p => p.id));
  }

  let scopeRange: { lower: string; upper: string; mode: "under" | "outside" } | null = null;
  if (place !== undefined) {
    if ("under" in place) {
      if (exactPlaces) return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
      const sp = host.place(text(place.under, "under"));
      if (!sp) return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
      if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
        return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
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

  const may = new Map<Id, boolean>();
  const ancestorNames = new Map<Id, string>();
  const rootListCache = new Map<Id, Id | null>();
  const visible = async (p: Place): Promise<boolean> => {
    if (secretIdSet.has(p.id) || inSecretCut(p.path)) return false;
    const known = may.get(p.id);
    if (known !== undefined) return known;
    const ids = p.path.split(SEPARATOR);
    const start =
      boundPlaceIds !== null
        ? exactPlaces
          ? boundPlaceIds.has(p.id)
            ? ids.length - 1
            : -1
          : ids.findIndex(id => boundPlaceIds.has(id))
        : own === undefined
          ? 0
          : Math.max(0, ids.indexOf(own));
    if (boundPlaceIds !== null && start === -1) {
      may.set(p.id, false);
      return false;
    }
    let holds = true;
    for (const id of ids.slice(start)) {
      let ok = may.get(id);
      if (ok === undefined) {
        const at = id === p.id ? p : host.place(id);
        const list = at
          ? !at.path.includes(SEPARATOR) && rootListCache.has(at.id)
            ? rootListCache.get(at.id)!
            : host.governing(who, at.path)
          : null;
        const permId = at ? ask(at) : null;
        ok =
          at !== null &&
          at !== undefined &&
          list !== null &&
          permId !== null &&
          host.holds(who, list, user, permId) === true;
        if (ok && also !== undefined) {
          const extra = also(at!);
          ok = extra instanceof Promise ? await extra : extra;
        }
        may.set(id, ok);
      }
      if (!ok) {
        holds = false;
        break;
      }
    }
    may.set(p.id, holds);
    return holds;
  };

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
      if (readableTops.length === 0) return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
    }
  }

  const everywhere = boundPlaces === null && scopeRange?.mode !== "under" && readableTops === null;
  const outRange: readonly [string, string] | null =
    scopeRange?.mode === "outside" ? [scopeRange.lower, scopeRange.upper] : null;
  if (everywhere) return { everywhere: true, spans: null, outRange, narrowIds: null };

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
  const spans = subtractPathSpans(rawSpans, cuts);
  if (spans.length === 0) return { everywhere: false, spans: [], outRange, narrowIds: [] };

  const spansJson = JSON.stringify(spans);
  const placesCap = searchBounds.placesMost;
  const size =
    (host.db
      .query<{ n: number }, { $spans: string; $n: number }>(sqlitePlacesSql.countPlaces())
      .get({ $spans: spansJson, $n: placesCap + 1 })?.n ?? 0);
  if (size === 0) return { everywhere: false, spans, outRange, narrowIds: [] };
  if (size > placesCap) return { everywhere: false, spans, outRange, narrowIds: null };

  const rows = host.db
    .query<{ id: string }, { $spans: string; $outLo: string; $outHi: string }>(
      `select a.id from json_each($spans) p cross join atom a on a.path >= p.value->>0 and a.path < p.value->>1
       where ${SQLITE_ASK_NOT_ID_NAMED} and not (a.path >= $outLo and a.path < $outHi)`,
    )
    .all({ $spans: spansJson, $outLo: outRange?.[0] ?? "", $outHi: outRange?.[1] ?? "" });
  return { everywhere: false, spans, outRange, narrowIds: rows.map(r => r.id) };
}

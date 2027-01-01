// SM1, SM2c, SM3, SM5a, SR11, SR12, SR16, SR17, CL4: PostgreSQL any-of content-word passage search for `ask`.
// Takes what it needs of the kernel via `PgSearchHost`; imports only types from ../kernel.

import type { TransactionSQL } from "bun";
import { AtomError, PAGE_LIMIT, type Id, type JsonObject } from "../../../contract/model";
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
import type { PgSearchHost } from "./postgres";
import type { PgPartialRow, PgPlaceSeenRow } from "./postgres-partial";
import { pgPlacesSql } from "./postgres-places";

const INTERSECTION_PAIR_CAP = 6;
const ID_NAMED_TYPE_LIST = [...ID_NAMED_TYPES];

function popcount16(mask: number): number {
  return popcount8(mask & 0xff) + popcount8((mask >>> 8) & 0xff);
}

function escapePgRegex(s: string): string {
  return s.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Runs PostgreSQL `askWordSearchAs`: SR11/SR12 places/index road split + drawn bounds + any-of BM25 passages. */
export async function askWordSearchAsPg<R extends PgPartialRow, Who>(
  host: PgSearchHost<R, Who>,
  pg: TransactionSQL,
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

  const who = await host.whoPg(pg);
  if (!who) return { hits: [], more: false };
  const ask = await host.askerPg(pg, permission);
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
  const matchesFilters = (row: PgPlaceSeenRow): boolean =>
    (filterType === undefined || row.type === filterType) &&
    (filterUpdatedSince === null || row.updated_at >= filterUpdatedSince);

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
      const sp = await host.placeRowPg(pg, text(place.under, "under"));
      if (!sp) return { hits: [], more: false };
      if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
        return { hits: [], more: false };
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
  const matchesBound = (p: Place): boolean => {
    if (boundPlaceIds === null) return true;
    if (exactPlaces) return boundPlaceIds.has(p.id);
    return boundPlaces!.some(b => p.path === b.path || p.path.startsWith(b.path + SEPARATOR));
  };

  // Strict no-op when `ws === null` (all read paths — never starts or waits for a write).
  await host.flushPendingTexts(pg);

  const may = new Map<Id, boolean>();
  const ancestorNames = new Map<Id, string>();
  const listByAtom = new Map<Id, Id | null>();
  const placeCache = new Map<Id, Place | null>();
  const holdsCache = new Map<string, boolean>();
  let hiddenAsked = 0;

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
    if (secretIdSet.has(p.id) || inSecretCut(p.path)) return false;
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
      let ok = may.get(id);
      if (ok === undefined) {
        let at: Place | null | undefined = id === p.id ? p : placeCache.get(id);
        if (at === undefined) {
          at = await host.placeRowPg(pg, id);
          placeCache.set(id, at);
        }
        const list = at ? await governingCached(at.path) : null;
        const permId = at ? await ask(at) : null;
        let held = false;
        if (at !== null && list !== null && permId !== null) {
          const hKey = `${list}\0${permId}`;
          const cachedHold = holdsCache.get(hKey);
          if (cachedHold !== undefined) {
            held = cachedHold;
          } else {
            held = (await host.holdsPg(pg, who, list, user, permId)) === true;
            holdsCache.set(hKey, held);
          }
        }
        ok = held;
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

  // Discover readable roots (mirroring `postgres.ts:398-455`) so closed roots never consume budget.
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
      if (readableTops.length === 0) return { hits: [], more: false };
    }
  }
  // Reset closed-root count before Fast Path A and the places/index split (SR11).
  hiddenAsked = 0;

  interface CandMeta {
    readonly row: PgPlaceSeenRow;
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
    // Preload visibility lists/ancestors in slices of 200 to avoid per-row round-trips.
    const PRELOAD_SLICE = 200;
    const filteredOutMost = searchBounds.filteredOutMost;
    let filteredOut = 0;
    let docsLeft = searchBounds.rankDocsMost;
    let bytesLeft = searchBounds.rankBytesMost;
    const visibleMetas: CandMeta[] = [];

    for (let i = 0; i < metas.length; i++) {
      if (hiddenAsked >= listLookAtMost || filteredOut >= filteredOutMost) {
        truncated = true;
        break;
      }
      if (visibleMetas.length >= docsLeft) {
        truncated = true;
        break;
      }
      if (i % PRELOAD_SLICE === 0) {
        await prepareVisible(metas.slice(i, i + PRELOAD_SLICE).map(m => m.row));
      }
      const m = metas[i]!;
      if (!(await visible(m.row))) continue;
      if (hasFilters && !matchesFilters(m.row)) {
        filteredOut++;
        continue;
      }
      visibleMetas.push(m);
    }
    if (visibleMetas.length === 0) return { hits: [], more: truncated };

    const byteRows = await pg<{ id: Id; bytes: number }[]>`
      SELECT id, octet_length(doc)::int AS bytes FROM atom WHERE id = ANY(${visibleMetas.map(m => m.row.id)}::text[])
    `;
    const bytesById = new Map<Id, number>();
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
    const pathsFor = async (typeName: string): Promise<SearchPath[]> => {
      let p = pathsCache.get(typeName);
      if (p === undefined) {
        p = await host.searchPathsOfPg(pg, typeName);
        pathsCache.set(typeName, p);
      }
      return p;
    };

    const docRows = await pg<{ id: Id; doc: string; type: string }[]>`
      SELECT id, doc, type FROM atom WHERE id = ANY(${toRead.map(m => m.row.id)}::text[])
    `;
    const docById = new Map<Id, { id: Id; doc: string; type: string }>();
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
        paths: await pathsFor(m.row.type),
        nameEqualsQuestion: m.nameEquals,
      });
    }

    const hits = rankAskWordPassages(docs, plan, { limit });
    return { hits, more: truncated, ancestorNames };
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

  // Helper: score an explicit list of IDs (used by Fast Path A) without any per-word cap.
  const runPlacesForIds = async (ids: readonly Id[]): Promise<AskWordSearchResult> => {
    if (ids.length === 0) return { hits: [], more: false };
    const rows = await pg<PgPlaceSeenRow[]>`
      SELECT id, parent_id, path, name, type, system, updated_at::text AS updated_at
      FROM atom
      WHERE id = ANY(${ids}::text[])
    `;
    const filtered = rows.filter(
      r => !ID_NAMED_TYPES.has(r.type) && !secretIdSet.has(r.id) && !inSecretCut(r.path) && matchesBound(r) && matchesPlace(r.path),
    );
    if (filtered.length === 0) return { hits: [], more: false };
    const bodyMask = new Map<Id, number>();
    const rowIds = filtered.map(r => r.id);
    const branches: string[] = [];
    const params: unknown[] = [rowIds];
    for (let i = 0; i < plan.slots.length; i++) {
      params.push(plan.slots[i]!.pgTsQuery);
      branches.push(
        `(SELECT ${i}::int AS slot_idx, id FROM atom_text WHERE id = ANY($1::text[]) AND tsv @@ $${params.length}::tsquery)`,
      );
    }
    const bodyRows = (await pg.unsafe(branches.join(" UNION ALL "), params)) as { slot_idx: number; id: Id }[];
    for (const r of bodyRows) bodyMask.set(r.id, (bodyMask.get(r.id) ?? 0) | (1 << r.slot_idx));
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

  // Compute readable path spans (mirroring `postgres.ts:600-650`).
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

  const loArr = spans.map(s => s[0]);
  const hiArr = spans.map(s => s[1]);
  const outLo = scopeRange?.mode === "outside" ? scopeRange.lower : "";
  const outHi = scopeRange?.mode === "outside" ? scopeRange.upper : "";
  const placesCap = searchBounds.placesMost;
  const sizeQuery = everywhere ? null : pgPlacesSql.countPlaces(loArr, hiArr, placesCap + 1);
  const size =
    sizeQuery === null
      ? Infinity
      : (((await pg.unsafe(sizeQuery.sql, sizeQuery.params)) as { n: number }[])[0]?.n ?? 0);
  if (!everywhere && size === 0) return { hits: [], more: false };

  // Road 1 — Places road (`<= 20,000` places): zero per-word cap, exact SR16 hidden invariance.
  if (!everywhere && size <= placesCap) {
    await pg`SELECT set_config('jit', 'off', true)`;
    const allFormsEscaped: string[] = [];
    const seenForm = new Set<string>();
    for (const slot of plan.slots) {
      for (const f of slot.forms) {
        if (f.length === 0 || seenForm.has(f)) continue;
        seenForm.add(f);
        allFormsEscaped.push(escapePgRegex(f));
      }
    }
    const params: unknown[] = [loArr, hiArr, outLo, outHi, ID_NAMED_TYPE_LIST];
    const maskExprs: string[] = [];
    for (let i = 0; i < plan.slots.length; i++) {
      params.push(plan.slots[i]!.pgTsQuery);
      maskExprs.push(`(CASE WHEN t.tsv @@ $${params.length}::tsquery THEN ${1 << i} ELSE 0 END)`);
    }
    const nameConds: string[] = [];
    if (allFormsEscaped.length > 0) {
      params.push(`\\m(${allFormsEscaped.join("|")})\\M`);
      nameConds.push(`(nt.plain ~ $${params.length})`);
    }
    if (plan.checkExactName) {
      params.push(normalizeNameSep(plan.foldedQuestion));
      const pFold = params.length;
      params.push(normalizeNameSep(plan.strippedQuestion));
      const pStrip = params.length;
      nameConds.push(`EXISTS (SELECT 1 FROM name_key nk WHERE nk.id = p.id AND ((nk.word = 0 AND nk.key = $${pFold}) OR (nk.word = 2 AND nk.key = $${pStrip})))`);
    }
    const nameHitSql = nameConds.length > 0 ? `(${nameConds.join(" OR ")})` : "false";
    const maskSql = maskExprs.length > 0 ? `(${maskExprs.join(" | ")})` : "0";
    const sql = `
      WITH places AS MATERIALIZED (
        SELECT a.id, a.parent_id, a.path, a.name, a.type, a.system, a.updated_at::text AS updated_at
        FROM UNNEST($1::text[], $2::text[]) AS sp(lo, hi)
        JOIN atom a ON a.path >= sp.lo AND a.path < sp.hi
        WHERE NOT (a.path >= $3 AND a.path < $4)
          AND NOT (a.type = ANY($5::text[]))
      ),
      scored AS (
        SELECT p.id, p.parent_id, p.path, p.name, p.type, p.system, p.updated_at,
               ${maskSql} AS body_mask,
               ${nameHitSql} AS name_hit
        FROM places p
        LEFT JOIN atom_text t ON t.id = p.id
        LEFT JOIN name_text nt ON nt.id = p.id
      )
      SELECT id, parent_id, path, name, type, system, updated_at, body_mask
      FROM scored
      WHERE body_mask <> 0 OR name_hit
    `;
    const rows = (await pg.unsafe(sql, params)) as Array<PgPlaceSeenRow & { body_mask: number }>;
    const metas: CandMeta[] = [];
    for (const row of rows) {
      if (secretIdSet.has(row.id) || inSecretCut(row.path) || !matchesBound(row) || !matchesPlace(row.path)) continue;
      const nameEquals =
        plan.checkExactName &&
        (fold(row.name.trim()) === plan.foldedQuestion || strip(row.name.trim()) === plan.strippedQuestion);
      const fullMask = addNameBits(row.name, Number(row.body_mask) || 0);
      if (!nameEquals && fullMask === 0) continue;
      metas.push({ row, nameEquals, wordCount: popcount16(fullMask) });
    }
    return await finalizeMetas(metas, false);
  }

  // Road 2 — Fast Path A (large folder hiding most descendants, leaving `<= FIND_READS = 1,000` visible).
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
      const seenNarrow = new Set<Id>();
      const narrowIds: Id[] = [];
      for (const p of belowUnder) {
        if (seenNarrow.has(p.id)) continue;
        seenNarrow.add(p.id);
        narrowIds.push(p.id);
      }
      return await runPlacesForIds(narrowIds);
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
      const seenNarrow = new Set<Id>();
      const narrowIds: Id[] = [];
      for (const raw of [...scanTops, ...scan.places]) {
        if (seenNarrow.has(raw.id) || ID_NAMED_TYPES.has(raw.type) || !matchesPlace(raw.path)) continue;
        seenNarrow.add(raw.id);
        narrowIds.push(raw.id);
      }
      return await runPlacesForIds(narrowIds);
    }
  }

  // Road 3 — Index road scoped to `spans` (when `!everywhere`) and `outLo`/`outHi`.
  // Note on PG single-word ordering: unordered `LIMIT perWordCap + 1` avoids sorting 100k GIN
  // hits; when a slot exceeds `perWordCap`, `more` is honestly reported `true` (SQLite FTS5
  // scans `ORDER BY rowid DESC` natively at zero cost).
  const candMask = new Map<Id, number>();
  const exactNameIds = new Set<Id>();
  let truncated = false;
  const addCand = (id: Id, bit: number) => {
    candMask.set(id, (candMask.get(id) ?? 0) | bit);
  };
  const capPlusOne = perWordCap + 1;

  // 1. Exact name match (up to 100 cp), scoped by `spans` when `!everywhere` and excluding `ID_NAMED_TYPES`.
  //    Always query both `word = 0` (folded) and `word = 2` (accent-stripped) so accented names
  //    like "Café" match unaccented "cafe" where `foldedKey === strippedKey`.
  if (plan.checkExactName) {
    const foldedKey = normalizeNameSep(plan.foldedQuestion);
    const strippedKey = normalizeNameSep(plan.strippedQuestion);
    const exParams: unknown[] = [foldedKey, strippedKey, outLo, outHi, ID_NAMED_TYPE_LIST];
    let spanJoin = "";
    if (!everywhere) {
      exParams.push(loArr);
      const pLo = exParams.length;
      exParams.push(hiArr);
      const pHi = exParams.length;
      spanJoin = `AND EXISTS (SELECT 1 FROM UNNEST($${pLo}::text[], $${pHi}::text[]) AS sp(lo, hi) WHERE a.path >= sp.lo AND a.path < sp.hi)`;
    }
    const keyRows = (await pg.unsafe(
      `SELECT nk.id FROM name_key nk JOIN atom a ON a.id = nk.id
       WHERE ((nk.word = 0 AND nk.key = $1) OR (nk.word = 2 AND nk.key = $2))
         AND NOT (a.type = ANY($5::text[]))
         AND NOT (a.path >= $3 AND a.path < $4)
         ${spanJoin}
       LIMIT 201`,
      exParams,
    )) as { id: Id }[];
    if (keyRows.length > 200) truncated = true;
    for (let j = 0; j < Math.min(keyRows.length, 200); j++) exactNameIds.add(keyRows[j]!.id);
  }

  // 2. Batch `atom_text` unordered posting lookup across all slots in ONE `UNION ALL` query.
  const overCapSlots: number[] = [];
  if (plan.slots.length > 0) {
    const textBranches: string[] = [];
    const textParams: unknown[] = [outLo, outHi, ID_NAMED_TYPE_LIST];
    let spanCond = "";
    if (!everywhere) {
      textParams.push(loArr);
      const pLo = textParams.length;
      textParams.push(hiArr);
      const pHi = textParams.length;
      spanCond = `AND EXISTS (SELECT 1 FROM UNNEST($${pLo}::text[], $${pHi}::text[]) AS sp(lo, hi) WHERE a.path >= sp.lo AND a.path < sp.hi)`;
    }
    for (let i = 0; i < plan.slots.length; i++) {
      textParams.push(plan.slots[i]!.pgTsQuery);
      textBranches.push(
        `(SELECT ${i}::int AS slot_idx, t.id FROM atom_text t JOIN atom a ON a.id = t.id WHERE t.tsv @@ $${textParams.length}::tsquery AND NOT (a.type = ANY($3::text[])) AND NOT (a.path >= $1 AND a.path < $2) ${spanCond} LIMIT ${capPlusOne})`,
      );
    }
    const textRows = (await pg.unsafe(textBranches.join(" UNION ALL "), textParams)) as { slot_idx: number; id: Id }[];
    const textSeen = new Array<number>(plan.slots.length).fill(0);
    const slotOver = new Array<boolean>(plan.slots.length).fill(false);
    for (const r of textRows) {
      const idx = r.slot_idx;
      const n = textSeen[idx]!;
      if (n >= perWordCap) {
        if (!slotOver[idx]) {
          slotOver[idx] = true;
          overCapSlots.push(idx);
          truncated = true;
        }
        continue;
      }
      textSeen[idx] = n + 1;
      addCand(r.id, 1 << idx);
    }
  }

  // 3. Name lookup on Road 3:
  //    - Covering B-tree Index Only Scan against `name_key (word, key, id)` (`COLLATE "C"`) using
  //      `[form, form || U+FFFF)` so punctuation after a word (`"Plan: Q1"`, `"Plan?"`, `"Plan—notes"`)
  //      is never missed.
  //    - Single combined regex pass on `name_text` to catch punctuation-joined interior tokens
  //      (`"foo:bar"` where `WORD_BREAKS` never emits a `word = 3` key for `"bar"`).
  //    - Inserts IDs with mask bit `0` and deduplicates by `id` so `addNameBits(row.name, mask)`
  //      computes exact Unicode-aware word-boundary bits without substring inflation or false counts.
  const nameSlotIdxs: number[] = [];
  const nameLoKeys: string[] = [];
  const nameHiKeys: string[] = [];
  const allFormsEscaped: string[] = [];
  const seenForm = new Set<string>();
  for (let i = 0; i < plan.slots.length; i++) {
    for (const form of plan.slots[i]!.forms) {
      if (form.length === 0) continue;
      nameSlotIdxs.push(i);
      nameLoKeys.push(form);
      nameHiKeys.push(form + "\uffff");
      if (!seenForm.has(form)) {
        seenForm.add(form);
        allFormsEscaped.push(escapePgRegex(form));
      }
    }
  }
  if (nameSlotIdxs.length > 0) {
    const nParams: unknown[] = [nameSlotIdxs, nameLoKeys, nameHiKeys, capPlusOne, outLo, outHi, ID_NAMED_TYPE_LIST];
    let nSpanCond = "";
    if (!everywhere) {
      nParams.push(loArr);
      const pLo = nParams.length;
      nParams.push(hiArr);
      const pHi = nParams.length;
      nSpanCond = `AND EXISTS (SELECT 1 FROM UNNEST($${pLo}::text[], $${pHi}::text[]) AS sp(lo, hi) WHERE a.path >= sp.lo AND a.path < sp.hi)`;
    }
    const nameRows = (await pg.unsafe(
      `SELECT v.slot_idx, nk.id
       FROM UNNEST($1::int[], $2::text[], $3::text[]) AS v(slot_idx, lo_k, hi_k)
       CROSS JOIN (VALUES (2::smallint), (3::smallint)) AS w(word)
       CROSS JOIN LATERAL (
         SELECT k.id FROM name_key k
         JOIN atom a ON a.id = k.id
         WHERE k.word = w.word AND k.key >= v.lo_k AND k.key < v.hi_k
           AND NOT (a.type = ANY($7::text[]))
           AND NOT (a.path >= $5 AND a.path < $6)
           ${nSpanCond}
         LIMIT $4
       ) nk`,
      nParams,
    )) as { slot_idx: number; id: Id }[];
    const seenNameIds = Array.from({ length: plan.slots.length }, () => new Set<Id>());
    for (const r of nameRows) {
      const idx = r.slot_idx;
      const set = seenNameIds[idx]!;
      if (set.has(r.id)) continue;
      if (set.size >= perWordCap) {
        truncated = true;
        continue;
      }
      set.add(r.id);
      addCand(r.id, 0);
    }

    // Catch punctuation-joined interior tokens (e.g. `"foo:bar"`). Note: POSIX `\m...\M` depends
    // on DB `LC_CTYPE` for non-ASCII scripts, so `addNameBits(row.name, mask)` re-validates all
    // matches via Unicode-aware `wordsOf(strip(row.name))`.
    if (allFormsEscaped.length > 0) {
      const rxParams: unknown[] = [`\\m(${allFormsEscaped.join("|")})\\M`, outLo, outHi, ID_NAMED_TYPE_LIST];
      let rxSpanCond = "";
      if (!everywhere) {
        rxParams.push(loArr);
        const pLo = rxParams.length;
        rxParams.push(hiArr);
        const pHi = rxParams.length;
        rxSpanCond = `AND EXISTS (SELECT 1 FROM UNNEST($${pLo}::text[], $${pHi}::text[]) AS sp(lo, hi) WHERE a.path >= sp.lo AND a.path < sp.hi)`;
      }
      const rxRows = (await pg.unsafe(
        `SELECT nt.id FROM name_text nt
         JOIN atom a ON a.id = nt.id
         WHERE nt.plain ~ $1
           AND NOT (a.type = ANY($4::text[]))
           AND NOT (a.path >= $2 AND a.path < $3)
           ${rxSpanCond}
         LIMIT ${capPlusOne}`,
        rxParams,
      )) as { id: Id }[];
      if (rxRows.length > perWordCap) truncated = true;
      const rxTake = Math.min(rxRows.length, perWordCap);
      for (let j = 0; j < rxTake; j++) addCand(rxRows[j]!.id, 0);
    }
  }

  // 4. All-common intersection (1a): when 2+ slots exceeded `perWordCap`, query them TOGETHER
  //    (`a & b & c`), falling back to one `UNION ALL` of pairs if empty.
  if (overCapSlots.length >= 2) {
    const intParams: unknown[] = [outLo, outHi, ID_NAMED_TYPE_LIST];
    let intSpanCond = "";
    if (!everywhere) {
      intParams.push(loArr);
      const pLo = intParams.length;
      intParams.push(hiArr);
      const pHi = intParams.length;
      intSpanCond = `AND EXISTS (SELECT 1 FROM UNNEST($${pLo}::text[], $${pHi}::text[]) AS sp(lo, hi) WHERE a.path >= sp.lo AND a.path < sp.hi)`;
    }
    const allTsQ = overCapSlots.map(i => `(${plan.slots[i]!.pgTsQuery})`).join(" & ");
    intParams.push(allTsQ);
    const interRows = (await pg.unsafe(
      `SELECT t.id FROM atom_text t JOIN atom a ON a.id = t.id WHERE t.tsv @@ $${intParams.length}::tsquery AND NOT (a.type = ANY($3::text[])) AND NOT (a.path >= $1 AND a.path < $2) ${intSpanCond} LIMIT ${perWordCap}`,
      intParams,
    )) as { id: Id }[];
    let allMask = 0;
    for (const i of overCapSlots) allMask |= 1 << i;
    for (const r of interRows) addCand(r.id, allMask);

    if (interRows.length === 0 && overCapSlots.length >= 3) {
      const capSlots = overCapSlots.slice(0, INTERSECTION_PAIR_CAP);
      const pairBranches: string[] = [];
      const pairMasks: number[] = [];
      const pairParams: unknown[] = [outLo, outHi, ID_NAMED_TYPE_LIST];
      let pSpanCond = "";
      if (!everywhere) {
        pairParams.push(loArr);
        const pLo = pairParams.length;
        pairParams.push(hiArr);
        const pHi = pairParams.length;
        pSpanCond = `AND EXISTS (SELECT 1 FROM UNNEST($${pLo}::text[], $${pHi}::text[]) AS sp(lo, hi) WHERE a.path >= sp.lo AND a.path < sp.hi)`;
      }
      for (let a = 0; a < capSlots.length; a++) {
        for (let b = a + 1; b < capSlots.length; b++) {
          const ia = capSlots[a]!;
          const ib = capSlots[b]!;
          const pIdx = pairMasks.length;
          pairMasks.push((1 << ia) | (1 << ib));
          pairParams.push(`(${plan.slots[ia]!.pgTsQuery}) & (${plan.slots[ib]!.pgTsQuery})`);
          pairBranches.push(
            `(SELECT ${pIdx}::int AS pair_idx, t.id FROM atom_text t JOIN atom a ON a.id = t.id WHERE t.tsv @@ $${pairParams.length}::tsquery AND NOT (a.type = ANY($3::text[])) AND NOT (a.path >= $1 AND a.path < $2) ${pSpanCond} LIMIT ${perWordCap})`,
          );
        }
      }
      if (pairBranches.length > 0) {
        const pairRows = (await pg.unsafe(pairBranches.join(" UNION ALL "), pairParams)) as { pair_idx: number; id: Id }[];
        for (const r of pairRows) addCand(r.id, pairMasks[r.pair_idx]!);
      }
    }
  }

  // 5. Cut-word re-check (1b): for gathered candidates missing any bit in `overCapSlots`,
  //    re-check the cut words ONLY against those candidates so `wordCount` is exact.
  if (overCapSlots.length > 0 && candMask.size > 0) {
    let requiredMask = 0;
    for (const i of overCapSlots) requiredMask |= 1 << i;
    const needRecheck: Id[] = [];
    for (const [id, mask] of candMask) {
      if ((mask & requiredMask) !== requiredMask) needRecheck.push(id);
    }
    if (needRecheck.length > 0) {
      const rcBranches: string[] = [];
      const rcParams: unknown[] = [needRecheck];
      for (const i of overCapSlots) {
        rcParams.push(plan.slots[i]!.pgTsQuery);
        rcBranches.push(
          `(SELECT ${i}::int AS slot_idx, id FROM atom_text WHERE id = ANY($1::text[]) AND tsv @@ $${rcParams.length}::tsquery)`,
        );
      }
      const rcRows = (await pg.unsafe(rcBranches.join(" UNION ALL "), rcParams)) as { slot_idx: number; id: Id }[];
      for (const r of rcRows) addCand(r.id, 1 << r.slot_idx);
    }
  }

  for (const id of exactNameIds) {
    if (!candMask.has(id)) candMask.set(id, 0);
  }
  if (candMask.size === 0) return { hits: [], more: truncated };

  // 6. Batch-read doc-free place metadata and sort strictly by
  //    (nameEqualsQuestion DESC, distinct matched words DESC, updated_at DESC, id ASC).
  const allIds = [...candMask.keys()];
  const seenRows = await pg<PgPlaceSeenRow[]>`
    SELECT id, parent_id, path, name, type, system, updated_at::text AS updated_at
    FROM atom
    WHERE id = ANY(${allIds}::text[])
  `;

  const metas: CandMeta[] = [];
  for (const row of seenRows) {
    if (ID_NAMED_TYPES.has(row.type) || secretIdSet.has(row.id) || inSecretCut(row.path)) continue;
    if (!matchesBound(row) || !matchesPlace(row.path)) continue;
    const mask = candMask.get(row.id) ?? 0;
    const nameEquals =
      exactNameIds.has(row.id) &&
      (fold(row.name.trim()) === plan.foldedQuestion || strip(row.name.trim()) === plan.strippedQuestion);
    const fullMask = addNameBits(row.name, mask);
    // Drop substring-only `name_key` / `name_text` candidates with zero whole-word match.
    if (!nameEquals && fullMask === 0) continue;
    metas.push({ row, nameEquals, wordCount: popcount16(fullMask) });
  }

  return await finalizeMetas(metas, truncated);
}

/**
 * Resolves the caller's readable `spans`, `outRange`, and narrow-road `narrowIds` (`<= PLACES_MOST`)
 * for `ask` meaning scanning (`SM7`) and caller-scoped `catching_up` (`SM8a`).
 */
export async function askScopeOfPg<R extends PgPartialRow, Who>(
  host: PgSearchHost<R, Who>,
  pg: TransactionSQL,
  user_id: Id,
  permission: string,
  options?: {
    readonly also?: (place: Place) => boolean | Promise<boolean>;
    readonly from?: Id;
    readonly place?: FindPlace;
  },
): Promise<AskScope> {
  const user = text(user_id, "user_id");
  const who = await host.whoPg(pg);
  if (!who) return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
  const ask = await host.askerPg(pg, permission);
  const also = options?.also;
  const own = options?.from === undefined ? undefined : text(options.from, "from");
  const place = options?.place;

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
      const fp = loaded.get(id);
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
      const sp = await host.placeRowPg(pg, text(place.under, "under"));
      if (!sp) return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
      if (boundPlaces !== null && !boundPlaces.some(t => sp.path === t.path || sp.path.startsWith(t.path + SEPARATOR))) {
        return { everywhere: false, spans: [], outRange: null, narrowIds: [] };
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

  const may = new Map<Id, boolean>();
  const ancestorNames = new Map<Id, string>();
  const listByAtom = new Map<Id, Id | null>();
  const placeCache = new Map<Id, Place | null>();
  const holdsCache = new Map<string, boolean>();
  const prepareVisible = async (rows: readonly Place[]): Promise<void> => {
    const needLists = new Set<Id>();
    const needPlaces = new Set<Id>();
    for (const row of rows) {
      placeCache.set(row.id, row);
      const ids = row.path.split(SEPARATOR);
      for (let i = 0; i < ids.length; i++) {
        const seg = ids[i]!;
        if (!listByAtom.has(seg)) needLists.add(seg);
        if (i < ids.length - 1 && !may.has(seg) && !placeCache.has(seg)) needPlaces.add(seg);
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
        SELECT id, parent_id, path, name, type, system FROM atom WHERE id = ANY(${pg.array(placeIds, "TEXT")})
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
    if (secretIdSet.has(p.id) || inSecretCut(p.path)) return false;
    const known = may.get(p.id);
    if (known !== undefined) return known;
    placeCache.set(p.id, p);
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
        let at: Place | null | undefined = id === p.id ? p : placeCache.get(id);
        if (at === undefined) {
          at = await host.placeRowPg(pg, id);
          placeCache.set(id, at);
        }
        const list = at ? await governingCached(at.path) : null;
        const permId = at ? await ask(at) : null;
        let held = false;
        if (at !== null && list !== null && permId !== null) {
          const hKey = `${list}\0${permId}`;
          const cached = holdsCache.get(hKey);
          if (cached !== undefined) held = cached;
          else {
            held = (await host.holdsPg(pg, who, list, user, permId)) === true;
            holdsCache.set(hKey, held);
          }
        }
        ok = held;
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

  const loArr = spans.map(s => s[0]);
  const hiArr = spans.map(s => s[1]);
  const placesCap = searchBounds.placesMost;
  const sizeQuery = pgPlacesSql.countPlaces(loArr, hiArr, placesCap + 1);
  const size = (((await pg.unsafe(sizeQuery.sql, sizeQuery.params)) as { n: number }[])[0]?.n ?? 0);
  if (size === 0) return { everywhere: false, spans, outRange, narrowIds: [] };
  if (size > placesCap) return { everywhere: false, spans, outRange, narrowIds: null };

  const outLo = outRange?.[0] ?? "";
  const outHi = outRange?.[1] ?? "";
  const rows = await pg<{ id: string }[]>`
    SELECT a.id
    FROM UNNEST(${pg.array(loArr, "TEXT")}::text[], ${pg.array(hiArr, "TEXT")}::text[]) AS sp(lo, hi)
    JOIN atom a ON a.path >= sp.lo AND a.path < sp.hi
    WHERE NOT (a.path >= ${outLo} AND a.path < ${outHi})
      AND NOT (a.type = ANY(${pg.array(ID_NAMED_TYPE_LIST, "TEXT")}))
  `;
  return { everywhere: false, spans, outRange, narrowIds: rows.map(r => r.id) };
}

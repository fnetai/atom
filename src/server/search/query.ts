// SM1 to SM13, GR6, SR11, SR12, SR14, SR15, SR16, W11, W14, AG2, AG3, MC8:
// `POST /api/v1/query` and MCP `query` shared execution.
//
// Two-phase design (SM6):
// 1. Embed the question (and run `VecSync` catch-up) strictly OUTSIDE any DB snapshot/lock.
// 2. Open ONE `kernel.reading` snapshot for words, scope check, `vec_state`/`content_hash`
//    verification, `kind = 'question'` passage selection, `catching_up` status, permissions,
//    certainty-first combining (no blind rank fusion), and `GR6` `related` atoms (<= 3 per passage).

import { AtomError, NAME_LIMIT, type Id, type JsonObject } from "../../../contract/model";
import { QUERY_PASSAGES_PER_ATOM_MAX, QUERY_INPUT_MAX_CP, extractQueryWordPlan, type QueryWordPassageHit } from "../../kernel/query-words";
import { EDGE_CAP_PER_KIND, type EdgeKind } from "../../kernel/edges";
import { ID_NAMED_TYPES, strip, wordsOf } from "../../kernel/fold";
import {
  LIST_LOOK_AT_MOST,
  type FindFilters,
  type FindPlace,
  type Kernel,
  type KernelReader,
  type Place,
  type PlaceMeta,
} from "../../kernel/kernel";
import { cutPassages, PASSAGE_MAX_CP, PASSAGE_TEXT_BYTES_MAX, projectFallbackFieldsText, verifyPassageInCut, type CutDocumentResult, type CutPassage } from "../../kernel/passages";
import { SEPARATOR } from "../../kernel/rules";
import { drawSearchBudget, parseStrictIsoTimestamp, searchBounds } from "../../kernel/search-rank";
import { cutUtf8, isMarkdownAtomType, type SearchPath } from "../../kernel/text";
import { classifyDoorSure, classifySure, doorThresholdForK, type SureLevel } from "../../kernel/vec/models";
import { unpackQuantizedVec, type QuantizedVec } from "../../kernel/vec/quantize";
import type { VecRowRecord } from "../../kernel/vec-store";
import type { AgentReads } from "../agents/reads";
import { within, type Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT, type Guard } from "../changes";
import { directoryOf } from "../directory";
import { applySupersedesRanking, readSupersededForPage } from "../links/superseded";
import { ListingGate, listingGateParams, withListingGate } from "../list-gate";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { isPlaceScoped, placesOf } from "../places";
import { answer, type Handler } from "../serve";
import type { VecMeaningState, VecRuntime } from "../vec/runtime";
import { searchPrincipalOf, SearchRate, searching, validateFolderTarget } from "./find";
import { searchAlso } from "./predicate";

/** SM2a: default and maximum passages returned by HTTP/MCP `query`. */
export const QUERY_HTTP_LIMIT_DEFAULT = 5;
export const QUERY_HTTP_LIMIT_MAX = 10;

/** SM7: wide-road vector scan candidate cap. */
const WIDE_MEANING_CANDIDATES = 1_000;
const MEANING_VERIFY_BATCH = 32;

/** GR6: at most 3 related atoms per passage, inspecting at most 20 siblings. */
const ASK_RELATED_MAX = 3;
const ASK_SIBLINGS_INSPECT_MAX = 20;

/** SM8a: bounded caller-scoped dirty-queue probe limit. */
const CATCHING_UP_PROBE_LIMIT = 65;

export type QueryFoundBy = "words" | "meaning" | "both" | "queries";
export type QueryRelatedWhy = "links to" | "linked from" | "references" | "referenced by" | "in the same folder";

export interface QueryRelatedItem {
  readonly id: Id;
  readonly name: string;
  readonly why: QueryRelatedWhy;
}

export interface QueryPassage {
  readonly id: Id;
  readonly path: Id[];
  readonly names: string[];
  readonly name: string;
  readonly type: string;
  readonly heading: string;
  readonly text: string;
  readonly updated_at: string;
  readonly score: number | null;
  readonly sure: SureLevel;
  readonly found_by: QueryFoundBy;
  readonly related: QueryRelatedItem[];
  readonly superseded?: true;
  readonly superseded_by?: { readonly id: Id; readonly name: string };
}

export interface QueryOutcome {
  readonly passages: QueryPassage[];
  readonly meaning: VecMeaningState;
  readonly calibrated: boolean;
  readonly more: boolean;
  readonly nothing_sure: boolean;
}

export interface RunQueryOptions {
  readonly query: string;
  readonly limit?: number;
  readonly under?: Id;
  readonly type?: string;
  readonly updated_since?: string;
  readonly excludeSignIn: boolean;
  readonly signal?: AbortSignal;
}

const SURE_RANK: Record<SureLevel, number> = { high: 2, middling: 1, low: 0 };
const REL_WHY_RANK: Record<QueryRelatedWhy, number> = {
  "links to": 0,
  "linked from": 1,
  references: 2,
  "referenced by": 3,
  "in the same folder": 4,
};

function maxSure(a: SureLevel, b: SureLevel): SureLevel {
  return SURE_RANK[a] >= SURE_RANK[b] ? a : b;
}

function readFieldValue(doc: Record<string, unknown>, parts: readonly string[]): unknown {
  let cur: unknown = doc;
  for (const part of parts) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function cutAtomField(doc: JsonObject, atomType: string, path: SearchPath): CutDocumentResult | null {
  // SM13: never return or score raw frontmatter `fields` passages (including legacy Format 19 rows).
  if (path.kind === "fields") return null;
  const raw = readFieldValue(doc as Record<string, unknown>, path.parts);
  if (raw === undefined) return null;
  let fieldText = "";
  if (path.kind === "string") {
    if (typeof raw === "string" && raw.length > 0) fieldText = raw;
  } else if (Array.isArray(raw)) {
    const lines: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.length > 0) lines.push(item);
    }
    if (lines.length > 0) fieldText = lines.join("\n");
  }
  if (fieldText.length === 0) return null;
  const bounded = cutUtf8(fieldText, PASSAGE_TEXT_BYTES_MAX);
  if (bounded.length === 0) return null;
  return cutPassages(bounded, {
    markdown: isMarkdownAtomType(atomType) && path.name === "text",
    maxBytes: PASSAGE_TEXT_BYTES_MAX,
  });
}

function cutFallbackFields(doc: JsonObject): CutDocumentResult | null {
  const projected = projectFallbackFieldsText(doc);
  if (projected.length === 0) return null;
  const bounded = cutUtf8(projected, PASSAGE_TEXT_BYTES_MAX);
  if (bounded.length === 0) return null;
  return cutPassages(bounded, { markdown: false, maxBytes: PASSAGE_TEXT_BYTES_MAX });
}

function dotQuantized(a: QuantizedVec, b: QuantizedVec): number {
  if (a.values.length !== b.values.length) return -Infinity;
  let sum = 0;
  for (let i = 0; i < a.values.length; i++) sum += a.values[i]! * b.values[i]!;
  return sum * a.scale * b.scale;
}

function trimWholeParagraphs(text: string, maxCp = PASSAGE_MAX_CP): string {
  if ([...text].length <= maxCp) return text;
  const paras = text.split(/\n{2,}/);
  const kept: string[] = [];
  let cpUsed = 0;
  for (const para of paras) {
    const addCp = [...para].length + (kept.length > 0 ? 2 : 0);
    if (cpUsed + addCp > maxCp) break;
    kept.push(para);
    cpUsed += addCp;
  }
  if (kept.length > 0) return kept.join("\n\n");
  return [...text].slice(0, maxCp).join("");
}

function parseQueryBody(body: JsonObject): {
  query: string;
  limit: number;
  under: Id | undefined;
  type: string | undefined;
  updated_since: string | undefined;
} {
  const keys = Object.keys(body);
  const validFolderId = (v: unknown): boolean =>
    typeof v === "string" && v.length > 0 && !/[\u0000-\u001f\u007f]/.test(v);
  const validType = (v: unknown): boolean =>
    typeof v === "string" &&
    v.length > 0 &&
    v.isWellFormed() &&
    Buffer.byteLength(v, "utf8") <= NAME_LIMIT &&
    !/[\u0000-\u001f\u007f]/.test(v);

  if (
    !keys.every(k => k === "query" || k === "limit" || k === "under" || k === "type" || k === "updated_since") ||
    typeof body.query !== "string" ||
    (body.under !== undefined && !validFolderId(body.under)) ||
    (body.type !== undefined && !validType(body.type))
  ) {
    throw new AtomError("input.invalid", "{ query, limit?, under?, type?, updated_since? }: invalid query parameters");
  }
  const trimmed = body.query.trim();
  const cpLen = [...trimmed].length;
  if (cpLen === 0 || cpLen > QUERY_INPUT_MAX_CP) {
    throw new AtomError("input.invalid", `query: 1 to ${QUERY_INPUT_MAX_CP} characters`);
  }
  let limit = QUERY_HTTP_LIMIT_DEFAULT;
  if (body.limit !== undefined) {
    if (typeof body.limit !== "number" || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > QUERY_HTTP_LIMIT_MAX) {
      throw new AtomError("input.invalid", `limit: an integer from 1 to ${QUERY_HTTP_LIMIT_MAX}`);
    }
    limit = body.limit;
  }
  let updatedSince: string | undefined;
  if (body.updated_since !== undefined) {
    if (typeof body.updated_since !== "string") {
      throw new AtomError("input.invalid", "updated_since: a valid ISO-8601 timestamp with timezone");
    }
    const parsed = parseStrictIsoTimestamp(body.updated_since);
    if (parsed === null) {
      throw new AtomError("input.invalid", "updated_since: a valid ISO-8601 timestamp with timezone");
    }
    updatedSince = parsed;
  }
  return {
    query: trimmed,
    limit,
    under: body.under as Id | undefined,
    type: body.type as string | undefined,
    updated_since: updatedSince,
  };
}

interface CombinedCandidate {
  id: Id;
  path: Id[];
  name: string;
  type: string;
  heading: string;
  text: string;
  updated_at: string;
  startU16: number;
  endU16: number;
  score: number | null;
  rankScore: number | null;
  bm25: number;
  sure: SureLevel;
  found_by: QueryFoundBy;
  nameEqualsQuery: boolean;
  nameHoldsAllWords: boolean;
  allWordsInPassage: boolean;
  wordSure: SureLevel | null;
  lowUnembeddedBoost: boolean;
  hasLiveVec: boolean;
  fromWords: boolean;
  fromMeaning: boolean;
  isQuestionMatch: boolean;
  marginScore: number | null;
}

/** True when `atomName` (without trailing file extension, folded) stands as whole words in `questionTokens`. */
export function nameStandsInQuery(atomName: string, questionTokens: readonly string[]): boolean {
  const base = atomName.replace(/\.[^./]+$/, "");
  const nameTokens = wordsOf(strip(base));
  if (nameTokens.length === 0 || nameTokens.length > questionTokens.length) return false;
  outer: for (let i = 0; i <= questionTokens.length - nameTokens.length; i++) {
    for (let j = 0; j < nameTokens.length; j++) {
      if (questionTokens[i + j] !== nameTokens[j]) continue outer;
    }
    return true;
  }
  return false;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function passageKey(id: Id, startU16: number, endU16: number): string {
  return `${id}\0${startU16}\0${endU16}`;
}

function clipPathIds(
  fullPath: readonly Id[],
  own: Id | undefined,
  placeIds: ReadonlySet<Id> | undefined,
  exact: boolean,
): Id[] {
  if (placeIds !== undefined) {
    if (exact) return [fullPath[fullPath.length - 1]!];
    const idx = fullPath.findIndex(id => placeIds.has(id));
    return idx >= 0 ? fullPath.slice(idx) : [];
  }
  if (own !== undefined) {
    const idx = fullPath.indexOf(own);
    if (idx >= 0) return fullPath.slice(idx);
  }
  return [...fullPath];
}

/**
 * GR6: gathers up to 3 visible related atoms for `targetId` inside the active `kernel.reading`
 * snapshot: explicit `'link'`/`'ref'` edges first, then up to 20 visible siblings (`"in the same folder"`).
 */
async function readAskRelated(
  tx: KernelReader,
  asker: Asker,
  targetMeta: PlaceMeta,
  also: (place: Place) => boolean | Promise<boolean>,
  own: Id | undefined,
  placeIds: ReadonlySet<Id> | undefined,
  exact: boolean,
  placeCache?: Map<Id, Place | null>,
): Promise<QueryRelatedItem[]> {
  const scope = asker.scope;
  const visCache = new Map<Id, boolean>();
  const canSeePlace = async (p: PlaceMeta): Promise<boolean> => {
    if (ID_NAMED_TYPES.has(p.type)) return false;
    const cached = visCache.get(p.id);
    if (cached !== undefined) return cached;
    const ids = p.path.split(SEPARATOR);
    let start: number;
    if (placeIds !== undefined) {
      if (exact) {
        if (!placeIds.has(p.id)) {
          visCache.set(p.id, false);
          return false;
        }
        start = ids.length - 1;
      } else {
        start = ids.findIndex(id => placeIds.has(id));
        if (start === -1) {
          visCache.set(p.id, false);
          return false;
        }
      }
    } else {
      start = own === undefined ? 0 : Math.max(0, ids.indexOf(own));
    }
    let ok = true;
    for (const seg of ids.slice(start)) {
      if (seg === p.id) {
        ok =
          (await tx.can(asker.user, "atom.get", p.id)) &&
          (scope === undefined || (await within(tx, scope, "atom.get", { id: p.id, parent_id: p.parent_id, system: p.system === 1 }))) &&
          (await also(p));
      } else {
        let anc: Place | null | undefined = placeCache?.get(seg);
        if (anc === undefined) {
          anc = await tx.place(seg);
          placeCache?.set(seg, anc);
        }
        ok =
          anc !== null &&
          (await tx.can(asker.user, "atom.get", anc.id)) &&
          (scope === undefined || (await within(tx, scope, "atom.get", { id: anc.id, parent_id: anc.parent_id, system: anc.system === 1 }))) &&
          (await also(anc));
      }
      if (!ok) break;
    }
    visCache.set(p.id, ok);
    return ok;
  };

  const candById = new Map<Id, QueryRelatedWhy>();
  const addEdge = (id: Id, why: QueryRelatedWhy) => {
    if (id === targetMeta.id) return;
    const prev = candById.get(id);
    if (prev === undefined || REL_WHY_RANK[why] < REL_WHY_RANK[prev]) candById.set(id, why);
  };

  const outRows = await tx.edgesFromBounded(targetMeta.id, EDGE_CAP_PER_KIND + 1, ["link", "ref"]);
  for (const r of outRows) addEdge(r.to_id, (r.kind as EdgeKind) === "link" ? "links to" : "references");
  const inLink = await tx.backlinkFromIdsPage(targetMeta.id, "link", "", 100);
  for (const fid of inLink) addEdge(fid, "linked from");
  const inRef = await tx.backlinkFromIdsPage(targetMeta.id, "ref", "", 100);
  for (const fid of inRef) addEdge(fid, "referenced by");

  const out: QueryRelatedItem[] = [];
  const seen = new Set<Id>();

  if (candById.size > 0) {
    const metas = await tx.atomPlacesMeta([...candById.keys()]);
    const ordered: Array<{ meta: PlaceMeta; why: QueryRelatedWhy }> = [];
    for (const [id, why] of candById) {
      const m = metas.get(id);
      if (m) ordered.push({ meta: m, why });
    }
    ordered.sort(
      (a, b) =>
        REL_WHY_RANK[a.why] - REL_WHY_RANK[b.why] ||
        (a.meta.updated_at < b.meta.updated_at ? 1 : a.meta.updated_at > b.meta.updated_at ? -1 : 0) ||
        (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0),
    );
    for (const entry of ordered) {
      if (out.length >= ASK_RELATED_MAX) break;
      if (!(await canSeePlace(entry.meta))) continue;
      seen.add(entry.meta.id);
      out.push({ id: entry.meta.id, name: entry.meta.name, why: entry.why });
    }
  }

  // Remaining slots (up to 3) filled by visible siblings, inspecting at most 20 siblings.
  if (out.length < ASK_RELATED_MAX && targetMeta.parent_id !== null) {
    const parent = await tx.place(targetMeta.parent_id);
    if (parent !== null) {
      const sibIds: Id[] = [];
      let cursor: string | undefined;
      let inspected = 0;
      while (inspected < ASK_SIBLINGS_INSPECT_MAX) {
        const want = Math.min(ASK_SIBLINGS_INSPECT_MAX - inspected + 1, 21);
        const page = await tx.childrenAs(asker.user, "atom.get", parent.id, { limit: want, ...(cursor ? { after: cursor } : {}) });
        for (const a of page.atoms) {
          if (a.id === targetMeta.id || seen.has(a.id) || ID_NAMED_TYPES.has(a.type)) continue;
          inspected++;
          sibIds.push(a.id);
          if (inspected >= ASK_SIBLINGS_INSPECT_MAX) break;
        }
        if (page.next === null || page.atoms.length === 0) break;
        cursor = page.next;
      }
      if (sibIds.length > 0) {
        const sibMetas = await tx.atomPlacesMeta(sibIds);
        for (const sid of sibIds) {
          if (out.length >= ASK_RELATED_MAX) break;
          const m = sibMetas.get(sid);
          if (!m || !(await canSeePlace(m))) continue;
          seen.add(m.id);
          out.push({ id: m.id, name: m.name, why: "in the same folder" });
        }
      }
    }
  }

  return out;
}

/** SM1 to SM14, GR6: executes one complete `query` request (zero DB locks across network waits). */
export async function runQuery(
  kernel: Kernel,
  vec: VecRuntime | null | undefined,
  asker: Asker,
  opts: RunQueryOptions,
): Promise<QueryOutcome> {
  const trimmed = opts.query.trim();
  const cpLen = [...trimmed].length;
  if (cpLen === 0 || cpLen > QUERY_INPUT_MAX_CP) {
    throw new AtomError("input.invalid", `query: 1 to ${QUERY_INPUT_MAX_CP} characters`);
  }
  const limit = opts.limit ?? QUERY_HTTP_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > QUERY_HTTP_LIMIT_MAX) {
    throw new AtomError("input.invalid", `limit: an integer from 1 to ${QUERY_HTTP_LIMIT_MAX}`);
  }
  if (opts.updated_since !== undefined && parseStrictIsoTimestamp(opts.updated_since) === null) {
    throw new AtomError("input.invalid", "updated_since: a valid ISO-8601 timestamp with timezone");
  }

  const plan = extractQueryWordPlan(trimmed);

  // Phase 1 (outside any DB lock/snapshot): embed the question if a vector runtime exists.
  const emb =
    vec !== null && vec !== undefined
      ? await vec.embedQuestion({
          question: trimmed,
          ownerId: asker.user,
          lane: asker.agent !== undefined ? "agent" : "person",
          signal: opts.signal,
        })
      : ({ ok: false, meaning: "off", gen: 0 } as const);

  // Phase 2: resolve caller scope + run narrow/wide scan with `VecSync` catch-up BEFORE opening
  // the single snapshot that computes everything returned. Skip Phase 2 when `!emb.ok` so
  // words-only (`meaning: "off"` / `"unavailable"`) runs strictly ONE `kernel.reading` snapshot.
  const preScope = emb.ok
    ? await kernel.reading(async tx => {
        const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn: opts.excludeSignIn });
        const own = (await directoryOf(tx, asker.user))?.id;
        let placeIds: ReadonlySet<Id> | undefined;
        let base: { places: readonly Id[]; exact: boolean } | undefined;
        let exact = false;
        if (isPlaceScoped(asker)) {
          const signInId = opts.excludeSignIn ? ((await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null) : null;
          const places = await placesOf(
            tx,
            asker,
            signInId === null ? undefined : p => p.id === signInId || p.path.includes(signInId),
          );
          placeIds = new Set(places.map(p => p.id));
          exact = asker.scope?.exact === true;
          base = { places: places.map(p => p.id), exact };
        }
        if (opts.under !== undefined) {
          await validateFolderTarget(tx, asker, also, own, opts.under, placeIds, exact);
        }
        const place: FindPlace | undefined =
          opts.under !== undefined ? (base ? { under: opts.under, ...base } : { under: opts.under }) : base;
        const scope = await tx.queryScopeOf(asker.user, "atom.get", { also, from: own, place });
        return { scope };
      })
    : { scope: null };

  // Run `VecSync` catch-up + scan outside the return snapshot so yielding never holds a DB tx open.
  const scanLimit =
    preScope.scope?.narrowIds !== null && preScope.scope?.narrowIds !== undefined
      ? Math.max(limit * 8, 64)
      : WIDE_MEANING_CANDIDATES;
  const allowedSet =
    preScope.scope?.narrowIds !== null && preScope.scope?.narrowIds !== undefined
      ? new Set(preScope.scope.narrowIds)
      : undefined;
  const scanRes =
    emb.ok && vec !== null && vec !== undefined && (allowedSet === undefined || allowedSet.size > 0)
      ? await vec.syncAndScan(emb.qVec, emb.gen, scanLimit, allowedSet)
      : null;

  const meaningBase: VecMeaningState = emb.ok
    ? scanRes === null
      ? "on"
      : scanRes.ok
        ? "on"
        : scanRes.meaning
    : emb.meaning;

  // Phase 3: ONE `kernel.reading` snapshot for words, live verification, `catching_up`,
  // combining, permissions, and `GR6` `related`.
  return await kernel.reading(async tx => {
    const placeCache = new Map<Id, Place | null>();
    const knownNames = new Map<Id, string>();
    const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn: opts.excludeSignIn });
    const ownPlace = await directoryOf(tx, asker.user);
    if (ownPlace) {
      placeCache.set(ownPlace.id, {
        id: ownPlace.id,
        parent_id: ownPlace.parent_id,
        path: ownPlace.path.join(SEPARATOR),
        name: ownPlace.name,
        type: ownPlace.type,
        system: ownPlace.system ? 1 : 0,
      });
    }
    const own = ownPlace?.id;
    let placeIds: ReadonlySet<Id> | undefined;
    let base: { places: readonly Id[]; exact: boolean } | undefined;
    let exact = false;
    if (isPlaceScoped(asker)) {
      const signInId = opts.excludeSignIn ? ((await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null) : null;
      const places = await placesOf(
        tx,
        asker,
        signInId === null ? undefined : p => p.id === signInId || p.path.includes(signInId),
      );
      for (const p of places) {
        placeCache.set(p.id, {
          id: p.id,
          parent_id: p.parent_id,
          path: p.path.join(SEPARATOR),
          name: p.name,
          type: p.type,
          system: p.system ? 1 : 0,
        });
      }
      placeIds = new Set(places.map(p => p.id));
      exact = asker.scope?.exact === true;
      base = { places: places.map(p => p.id), exact };
    }

    let underTarget: Place | undefined;
    if (opts.under !== undefined) {
      underTarget = await validateFolderTarget(tx, asker, also, own, opts.under, placeIds, exact);
      placeCache.set(underTarget.id, underTarget);
    }

    const place: FindPlace | undefined =
      underTarget !== undefined ? (base ? { under: underTarget.id, ...base } : { under: underTarget.id }) : base;
    const filters: FindFilters = {
      ...(opts.type !== undefined ? { type: opts.type } : {}),
      ...(opts.updated_since !== undefined ? { updatedSince: opts.updated_since } : {}),
    };

    const wordFetchLimit = Math.max(limit * 4, 20);
    const wordRes = await tx.queryWordSearchAs(asker.user, "atom.get", trimmed, {
      limit: wordFetchLimit,
      also,
      from: own,
      place,
      filters,
    });
    if (wordRes.ancestorNames) {
      for (const [id, name] of wordRes.ancestorNames) knownNames.set(id, name);
    }
    for (const h of wordRes.hits) knownNames.set(h.id, h.name);
    let more = wordRes.more;

    // Live visibility helper inside the snapshot (with ancestor cache).
    const visCache = new Map<Id, boolean>();
    const visibleMeta = async (m: PlaceMeta): Promise<boolean> => {
      if (ID_NAMED_TYPES.has(m.type)) return false;
      const cached = visCache.get(m.id);
      if (cached !== undefined) return cached;
      const ids = m.path.split(SEPARATOR);
      let start: number;
      if (placeIds !== undefined) {
        if (exact) {
          if (!placeIds.has(m.id)) {
            visCache.set(m.id, false);
            return false;
          }
          start = ids.length - 1;
        } else {
          start = ids.findIndex(id => placeIds.has(id));
          if (start === -1) {
            visCache.set(m.id, false);
            return false;
          }
        }
      } else {
        start = own === undefined ? 0 : Math.max(0, ids.indexOf(own));
      }
      if (underTarget !== undefined && !m.path.startsWith(underTarget.path + SEPARATOR)) {
        visCache.set(m.id, false);
        return false;
      }
      let ok = true;
      for (const seg of ids.slice(start)) {
        if (seg === m.id) {
          ok =
            (await tx.can(asker.user, "atom.get", m.id)) &&
            (asker.scope === undefined || (await within(tx, asker.scope, "atom.get", { id: m.id, parent_id: m.parent_id, system: m.system === 1 }))) &&
            (await also(m));
          if (ok) knownNames.set(m.id, m.name);
        } else {
          let anc: Place | null | undefined = placeCache.get(seg);
          if (anc === undefined) {
            anc = await tx.place(seg);
            placeCache.set(seg, anc);
          }
          ok =
            anc !== null &&
            (await tx.can(asker.user, "atom.get", anc.id)) &&
            (asker.scope === undefined || (await within(tx, asker.scope, "atom.get", { id: anc.id, parent_id: anc.parent_id, system: anc.system === 1 }))) &&
            (await also(anc));
          if (ok && anc) knownNames.set(anc.id, anc.name);
        }
        if (!ok) break;
      }
      visCache.set(m.id, ok);
      return ok;
    };

    const meta = emb.ok ? await tx.vecMeta() : null;
    const activeMeaningOk =
      emb.ok &&
      meta !== null &&
      meta.model !== null &&
      meta.gen === emb.gen &&
      meaningBase === "on" &&
      (scanRes === null || scanRes.ok);

    // Build word candidate set; check which word-hit passages have a valid live vector row.
    const wordAtomIds = [...new Set(wordRes.hits.map(h => h.id))];
    const wordVecRows =
      activeMeaningOk && wordAtomIds.length > 0 ? await tx.vecReadAtomRows(wordAtomIds, emb.gen) : new Map<Id, VecRowRecord[]>();

    const candidates = new Map<string, CombinedCandidate>();
    const addWordHit = (h: QueryWordPassageHit) => {
      const clipped = clipPathIds(h.path, own, placeIds, exact);
      const atomVecRows = activeMeaningOk ? wordVecRows.get(h.id) : undefined;
      const hasValidLiveVec =
        activeMeaningOk &&
        h.contentHash !== null &&
        atomVecRows !== undefined &&
        atomVecRows.some(
          r =>
            r.kind === "passage" &&
            (r.pathKey !== "fields" || h.isFieldsFallback === true) &&
            r.gen === emb.gen &&
            bytesEqual(r.contentHash, h.contentHash!),
        );
      const k = passageKey(h.id, h.startU16, h.endU16);
      candidates.set(k, {
        id: h.id,
        path: clipped,
        name: h.name,
        type: "", // populated from live placeMetas below
        heading: h.heading,
        text: trimWholeParagraphs(h.text),
        updated_at: h.updated_at,
        startU16: h.startU16,
        endU16: h.endU16,
        score: null,
        rankScore: null,
        bm25: h.bm25,
        sure: h.sure,
        found_by: "words",
        nameEqualsQuery: h.nameEqualsQuery,
        nameHoldsAllWords: h.nameHoldsAllWords,
        allWordsInPassage: h.allWordsInPassage,
        wordSure: h.sure,
        lowUnembeddedBoost: !h.doorOnly && (h.matchedWords >= 2 || h.inNameOrHeading),
        hasLiveVec: hasValidLiveVec,
        fromWords: true,
        fromMeaning: false,
        isQuestionMatch: false,
        marginScore: null,
      });
    };
    for (const h of wordRes.hits) addWordHit(h);

    // Live-verify meaning hits inside the snapshot (`SM6`, `SM7`, `SM10`).
    let calibrated = false;
    if (activeMeaningOk && emb.ok && scanRes !== null && scanRes.ok) {
      calibrated = emb.calibrated;
      const listLookAtMost = drawSearchBudget(
        LIST_LOOK_AT_MOST,
        searchBounds.matchesMost !== null ? LIST_LOOK_AT_MOST : null,
        asker.user,
        "ask_meaning_hidden",
        plan.contentWords,
      );
      const rawHits = scanRes.hits;
      if (rawHits.length >= scanLimit) more = true;

      const verifyTarget = Math.max(limit * 3, 24);
      const stateCache = new Map<Id, { seq: number; gen: number; rows: number }>();
      const metaCache = new Map<Id, PlaceMeta>();
      const vecRowsCache = new Map<Id, VecRowRecord[]>();

      let hiddenCount = 0;
      let filteredOut = 0;
      let docsLeft = searchBounds.rankDocsMost;
      let bytesLeft = searchBounds.rankBytesMost;
      const atomCutCache = new Map<Id, Map<string, CutDocumentResult | null>>();
      const meaningPerAtom = new Map<Id, number>();
      const bestMeaningScoreByAtom = new Map<Id, number>();
      const countedMeaningKeys = new Set<string>();
      let verifiedMeaningEligible = 0;

      const loadAtomCuts = async (m: PlaceMeta): Promise<Map<string, CutDocumentResult | null> | null> => {
        const cached = atomCutCache.get(m.id);
        if (cached !== undefined) return cached;
        if (docsLeft <= 0) {
          more = true;
          return null;
        }
        const atom = await tx.get(m.id);
        if (!atom) return null;
        const docBytes = Buffer.byteLength(JSON.stringify(atom.doc), "utf8");
        if (docBytes > bytesLeft) {
          more = true;
          return null;
        }
        docsLeft--;
        bytesLeft -= docBytes;
        const paths = await tx.searchPathsOf(m.type);
        const byKey = new Map<string, CutDocumentResult | null>();
        let fieldsPath: SearchPath | null = null;
        let hasBodyPassage = false;
        for (const p of paths) {
          if (p.kind === "fields") {
            fieldsPath ??= p;
            continue;
          }
          const c = cutAtomField(atom.doc, m.type, p);
          byKey.set(p.name, c);
          if (c !== null && c.passages.length > 0) hasBodyPassage = true;
        }
        // SM13: properties-only Markdown notes (no body passage) fall back to `doc.fields`
        // excluding `tags` and `queries` only. Body-bearing notes omit `fields` completely so
        // legacy Format 19 `fields` rows continue to drop on read.
        if (!hasBodyPassage && fieldsPath !== null && isMarkdownAtomType(m.type)) {
          byKey.set(fieldsPath.name, cutFallbackFields(atom.doc));
        }
        atomCutCache.set(m.id, byKey);
        return byKey;
      };

      let stopVerify = false;
      for (let offset = 0; offset < rawHits.length && !stopVerify; offset += MEANING_VERIFY_BATCH) {
        const batch = rawHits.slice(offset, offset + MEANING_VERIFY_BATCH);
        const needIds = [...new Set(batch.map(h => h.atomId).filter(id => !stateCache.has(id)))];
        if (needIds.length > 0) {
          const stFetched = await tx.vecStateByAtomIds(needIds);
          const metaFetched = await tx.atomPlacesMeta(needIds);
          const rowsFetched = await tx.vecReadAtomRows(needIds, emb.gen);
          for (const id of needIds) {
            const s = stFetched.get(id);
            if (s) stateCache.set(id, s);
            const m = metaFetched.get(id);
            if (m) metaCache.set(id, m);
            vecRowsCache.set(id, rowsFetched.get(id) ?? []);
          }
        }

        for (const hit of batch) {
          if (hiddenCount >= listLookAtMost || filteredOut >= searchBounds.filteredOutMost) {
            more = true;
            stopVerify = true;
            break;
          }
          const st = stateCache.get(hit.atomId);
          // SM10: drop stale slots when `vec_state` has moved past the slot's `seq` (or `gen`/`rows` mismatch).
          if (!st || st.seq > hit.seq || st.gen !== emb.gen || st.rows <= 0) continue;
          const pm = metaCache.get(hit.atomId);
          if (!pm) continue;
          if (!(await visibleMeta(pm))) {
            hiddenCount++;
            continue;
          }
          // SR15: filters run strictly after visibility checks.
          if (opts.type !== undefined && pm.type !== opts.type) {
            filteredOut++;
            continue;
          }
          if (opts.updated_since !== undefined && pm.updated_at < opts.updated_since) {
            filteredOut++;
            continue;
          }
          const atomRows = vecRowsCache.get(hit.atomId);
          if (!atomRows || atomRows.length === 0) continue;
          const row = atomRows.find(r => r.chunkNo === hit.chunkIdx && r.gen === emb.gen && r.kind === hit.kind);
          if (!row) continue;

          const cuts = await loadAtomCuts(pm);
          if (cuts === null) continue;
          const cut = cuts.get(row.pathKey);
          if (!cut) continue;

          let chosenPassage: CutPassage | null = null;
          let finalScore: number = hit.score;
          let rankScore: number | null = hit.score;
          let bodyScoreForMargin: number | null = null;
          let isQuestionMatch = false;
          let usedOpeningFallback = false;
          let mSure: SureLevel;

          if (hit.kind === "passage") {
            chosenPassage = verifyPassageInCut(cut, row.startU16, row.endU16, row.contentHash);
            if (!chosenPassage) continue; // SM6: stale content_hash dropped.
            bodyScoreForMargin = hit.score;
            rankScore = finalScore;
            mSure = classifySure(finalScore, {
              calibrated: emb.calibrated,
              sureHigh: emb.sureHigh,
              sureMid: emb.sureMid,
            });
          } else {
            // SM4, SM13: `kind = 'question'` door hit aligns the door score onto the body scale
            // using `max(0, doorMid(K) - sureMid)` for ranking (`rankScore`), returns honest raw
            // `max(bestBodyScore, doorScore)` in `score`, always returns the best live body
            // passage (opening fallback if none), classifies door certainty via the public
            // max-of-K threshold, and caps door-only certainty at `"middling"` (never `"high"`).
            // Margin lift remains body-only.
            isQuestionMatch = true;
            let bestScore = -Infinity;
            let bestPassage: CutPassage | null = null;
            for (const pRow of atomRows) {
              if (pRow.kind !== "passage" || pRow.gen !== emb.gen) continue;
              const pCut = cuts.get(pRow.pathKey);
              if (!pCut) continue;
              const liveP = verifyPassageInCut(pCut, pRow.startU16, pRow.endU16, pRow.contentHash);
              if (!liveP) continue;
              const unpacked = unpackQuantizedVec(pRow.vec, emb.qVec.values.length);
              if (!unpacked) continue;
              const s = dotQuantized(emb.qVec, unpacked);
              if (s > bestScore) {
                bestScore = s;
                bestPassage = liveP;
              }
            }
            let doorCount = 0;
            for (const r of atomRows) {
              if (r.kind === "question" && r.gen === emb.gen) doorCount++;
            }
            const doorMidK = emb.calibrated
              ? doorThresholdForK(emb.doorMid, emb.doorSpread, doorCount)
              : null;
            const doorCalibrated = emb.calibrated && doorMidK !== null && emb.sureMid !== null;
            const doorShift = doorCalibrated ? Math.max(0, doorMidK - emb.sureMid) : 0;
            const adjustedDoorScore = hit.score - doorShift;
            if (bestPassage !== null) {
              chosenPassage = bestPassage;
              finalScore = Math.max(bestScore, hit.score);
              rankScore = !emb.calibrated || doorCalibrated ? Math.max(bestScore, adjustedDoorScore) : bestScore;
              bodyScoreForMargin = bestScore;
              const bodySure = classifySure(bestScore, {
                calibrated: emb.calibrated,
                sureHigh: emb.sureHigh,
                sureMid: emb.sureMid,
              });
              const doorSure = classifyDoorSure(
                hit.score,
                { calibrated: emb.calibrated, doorMid: emb.doorMid, doorSpread: emb.doorSpread },
                doorCount,
              );
              mSure = maxSure(bodySure, doorSure);
              if (mSure === "high") mSure = "middling";
            } else {
              chosenPassage = cut.passages[0] ?? cuts.get("fields")?.passages[0] ?? null;
              finalScore = hit.score;
              rankScore = !emb.calibrated || doorCalibrated ? adjustedDoorScore : null;
              bodyScoreForMargin = null;
              usedOpeningFallback = true;
              mSure = "low";
            }
            if (!chosenPassage) continue;
          }

          const k = passageKey(pm.id, chosenPassage.startU16, chosenPassage.endU16);
          const existing = candidates.get(k);
          if (!usedOpeningFallback && bodyScoreForMargin !== null) {
            const prevAtomScore = bestMeaningScoreByAtom.get(pm.id);
            if (prevAtomScore === undefined || bodyScoreForMargin > prevAtomScore) {
              bestMeaningScoreByAtom.set(pm.id, bodyScoreForMargin);
            }
          }
          if (existing !== undefined) {
            existing.fromMeaning = true;
            existing.hasLiveVec = true;
            existing.score = existing.score === null ? finalScore : Math.max(existing.score, finalScore);
            existing.rankScore =
              rankScore === null
                ? existing.rankScore
                : existing.rankScore === null
                  ? rankScore
                  : Math.max(existing.rankScore, rankScore);
            existing.found_by = existing.fromWords
              ? "both"
              : existing.isQuestionMatch && isQuestionMatch
                ? "queries"
                : "meaning";
            existing.isQuestionMatch = existing.isQuestionMatch && isQuestionMatch;
            if (!usedOpeningFallback && bodyScoreForMargin !== null) {
              existing.marginScore =
                existing.marginScore === null ? bodyScoreForMargin : Math.max(existing.marginScore, bodyScoreForMargin);
            }
            existing.sure = maxSure(existing.sure, mSure);
          } else {
            candidates.set(k, {
              id: pm.id,
              path: clipPathIds(pm.path.split(SEPARATOR), own, placeIds, exact),
              name: pm.name,
              type: pm.type,
              heading: chosenPassage.heading,
              text: trimWholeParagraphs(chosenPassage.text),
              updated_at: pm.updated_at,
              startU16: chosenPassage.startU16,
              endU16: chosenPassage.endU16,
              score: finalScore,
              rankScore,
              bm25: 0,
              sure: mSure,
              found_by: isQuestionMatch ? "queries" : "meaning",
              nameEqualsQuery: false,
              nameHoldsAllWords: false,
              allWordsInPassage: false,
              wordSure: null,
              lowUnembeddedBoost: false,
              hasLiveVec: true,
              fromWords: false,
              fromMeaning: true,
              isQuestionMatch,
              marginScore: bodyScoreForMargin,
            });
          }

          if (!countedMeaningKeys.has(k)) {
            countedMeaningKeys.add(k);
            const used = meaningPerAtom.get(pm.id) ?? 0;
            if (used < QUERY_PASSAGES_PER_ATOM_MAX) {
              meaningPerAtom.set(pm.id, used + 1);
              verifiedMeaningEligible++;
              if (verifiedMeaningEligible >= verifyTarget) {
                stopVerify = true;
                break;
              }
            }
          }
        }
      }

      // SM3: lift short-note / short-query verified meaning hits from `low` to `middling` when
      // the model carries a measured margin pair and this caller saw at least 2 distinct atoms.
      if (
        emb.calibrated &&
        emb.sureMarginFloor !== null &&
        emb.sureMarginGap !== null &&
        bestMeaningScoreByAtom.size >= 2
      ) {
        const topAtomScores = [...bestMeaningScoreByAtom.values()].sort((a, b) => b - a);
        const fifthAtomScore = topAtomScores[Math.min(4, topAtomScores.length - 1)]!;
        for (const c of candidates.values()) {
          if (!c.fromMeaning || c.marginScore === null || c.sure !== "low") continue;
          const lifted = classifySure(
            c.marginScore,
            {
              calibrated: emb.calibrated,
              sureHigh: emb.sureHigh,
              sureMid: emb.sureMid,
              sureMarginFloor: emb.sureMarginFloor,
              sureMarginGap: emb.sureMarginGap,
            },
            fifthAtomScore,
          );
          if (lifted === "middling") c.sure = "middling";
        }
      }
    }

    // Determine final `meaning` status (`SM8a`: caller-scoped `catching_up`).
    let finalMeaning: VecMeaningState = meaningBase;
    if (emb.ok && meta !== null && meta.model === null) {
      finalMeaning = "off";
    } else if (activeMeaningOk && emb.ok && meta !== null) {
      let catchingUp = meta.fillAfter !== null;
      if (!catchingUp) {
        const scope = preScope.scope ?? (await tx.queryScopeOf(asker.user, "atom.get", { also, from: own, place }));
        const dirtyIds = await tx.vecQueueIdsInPaths(scope.spans, scope.outRange, CATCHING_UP_PROBE_LIMIT);
        if (dirtyIds.length > 0) {
          const dirtyMetas = await tx.atomPlacesMeta(dirtyIds);
          for (const did of dirtyIds) {
            const dm = dirtyMetas.get(did);
            if (dm && (await visibleMeta(dm))) {
              catchingUp = true;
              break;
            }
          }
        }
      }
      finalMeaning = catchingUp ? "catching_up" : "on";
    } else if (emb.ok && !activeMeaningOk) {
      finalMeaning = meta?.model === null ? "off" : "unavailable";
    }

    // Populate live atom `type` on word-only candidates.
    const needTypeIds = [...new Set([...candidates.values()].filter(c => c.type.length === 0).map(c => c.id))];
    const finalMetasMap = new Map<Id, PlaceMeta>();
    if (needTypeIds.length > 0) {
      const fetched = await tx.atomPlacesMeta(needTypeIds);
      for (const [id, m] of fetched) finalMetasMap.set(id, m);
    }
    for (const c of candidates.values()) {
      if (c.type.length === 0) {
        c.type = finalMetasMap.get(c.id)?.type ?? "";
      }
    }

    // Certainty-first deterministic order (no blind rank fusion).
    const tierOf = (c: CombinedCandidate): number => {
      if (c.sure === "high") return c.nameEqualsQuery ? 0 : 1;
      if (c.sure === "middling") {
        if (c.nameHoldsAllWords) return 0;
        if (c.fromWords && (c.allWordsInPassage || c.wordSure === "middling")) return 1;
        return 2;
      }
      // `low`: (0) unembedded word hits with >=2 content words (or 1 in name/heading),
      //        (1) meaning hits by score,
      //        (2) remaining word hits by BM25.
      if (activeMeaningOk && c.fromWords && !c.hasLiveVec && c.lowUnembeddedBoost) return 0;
      if (c.fromMeaning) return 1;
      return 2;
    };

    const questionTokens = wordsOf(strip(trimmed));
    const nameInQuestionById = new Map<Id, boolean>();
    const hasNameInQuestion = (c: CombinedCandidate): boolean => {
      const cached = nameInQuestionById.get(c.id);
      if (cached !== undefined) return cached;
      const v = nameStandsInQuery(c.name, questionTokens);
      nameInQuestionById.set(c.id, v);
      return v;
    };

    const sorted = [...candidates.values()].sort((a, b) => {
      const sDiff = SURE_RANK[b.sure] - SURE_RANK[a.sure];
      if (sDiff !== 0) return sDiff;
      const tDiff = tierOf(a) - tierOf(b);
      if (tDiff !== 0) return tDiff;
      const na = hasNameInQuestion(a);
      const nb = hasNameInQuestion(b);
      if (na !== nb) return na ? -1 : 1;
      // Within same certainty and sub-tier:
      const ta = tierOf(a);
      const rb = b.rankScore ?? -Infinity;
      const ra = a.rankScore ?? -Infinity;
      if (a.sure === "high" && ta === 1 && rb !== ra) return rb - ra;
      if (a.sure === "middling" && ta === 2 && rb !== ra) return rb - ra;
      if (a.sure === "low" && ta === 1 && rb !== ra) return rb - ra;
      if (a.bm25 !== b.bm25) return b.bm25 - a.bm25;
      if (rb !== ra) return rb - ra;
      if (a.updated_at < b.updated_at) return 1;
      if (a.updated_at > b.updated_at) return -1;
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return a.startU16 - b.startU16;
    });

    // Enforce <= 1 passage per atom (`SM2c`, `SM13`) and slice to `limit`.
    const picked: CombinedCandidate[] = [];
    const perAtom = new Map<Id, number>();
    for (const c of sorted) {
      const used = perAtom.get(c.id) ?? 0;
      if (used >= QUERY_PASSAGES_PER_ATOM_MAX) continue;
      if (picked.length >= limit) {
        more = true;
        break;
      }
      perAtom.set(c.id, used + 1);
      picked.push(c);
    }

    // Attach `GR6` `related` (<= 3 visible items per distinct atom) inside the same snapshot.
    const uniqueIds = [...new Set(picked.map(c => c.id))];
    const missingMetaIds = uniqueIds.filter(id => !finalMetasMap.has(id));
    if (missingMetaIds.length > 0) {
      const fetched = await tx.atomPlacesMeta(missingMetaIds);
      for (const [id, m] of fetched) finalMetasMap.set(id, m);
    }
    const relatedCache = new Map<Id, QueryRelatedItem[]>();
    for (const id of uniqueIds) {
      const pm = finalMetasMap.get(id);
      if (!pm) {
        relatedCache.set(id, []);
        continue;
      }
      relatedCache.set(id, await readAskRelated(tx, asker, pm, also, own, placeIds, exact, placeCache));
    }

    const missingNameIds = [...new Set(picked.flatMap(c => c.path))].filter(id => !knownNames.has(id));
    if (missingNameIds.length > 0) {
      const fetched = await tx.places(missingNameIds);
      for (const [id, p] of fetched) {
        placeCache.set(id, p);
        knownNames.set(id, p.name);
      }
    }

    // GR10/SM16: one bounded batch check per page inside the same snapshot.
    const sup = await readSupersededForPage(
      tx,
      asker,
      picked.map(c => c.id),
      { excludeSignIn: opts.excludeSignIn, own, placeIds, exact },
    );
    const rankedPicked = applySupersedesRanking(picked, sup.visibleSupersedersByTarget);

    const passages: QueryPassage[] = rankedPicked.map(c => {
      const supBy = sup.byTarget.get(c.id);
      return {
        id: c.id,
        path: c.path,
        names: c.path.map(id => knownNames.get(id) ?? ""),
        name: c.name,
        type: c.type,
        heading: c.heading,
        text: c.text,
        updated_at: c.updated_at,
        score: c.score,
        sure: c.sure,
        found_by: c.found_by,
        related: relatedCache.get(c.id) ?? [],
        ...(supBy !== undefined ? { superseded: true as const, superseded_by: { id: supBy.id, name: supBy.name } } : {}),
      };
    });

    const nothingSure = passages.length === 0 || passages.every(p => p.sure === "low");
    return {
      passages,
      meaning: finalMeaning,
      calibrated,
      more,
      nothing_sure: nothingSure,
    };
  });
}

/** `POST /api/v1/query`. */
export function queryHandler(
  kernel: Kernel,
  askerOf: AskerOf,
  guard: Guard,
  vec: VecRuntime | null | undefined,
  now?: () => number,
  sharedRate?: SearchRate,
  agentReads?: AgentReads,
  listGate: ListingGate = new ListingGate(),
): Handler {
  const rate = sharedRate ?? new SearchRate(now);
  return async req => {
    const asker = await askerOf(req);
    searching(asker);
    guard(req, asker);
    const parsed = parseQueryBody(await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large"));
    rate.take(searchPrincipalOf(asker));
    const gateTarget = listingGateParams(asker, req);
    return await withListingGate(listGate, gateTarget, req.signal, async () => {
      const out = await runQuery(kernel, vec, asker, {
        query: parsed.query,
        limit: parsed.limit,
        under: parsed.under,
        type: parsed.type,
        updated_since: parsed.updated_since,
        excludeSignIn: asker.agent !== undefined,
        signal: req.signal,
      });
      agentReads?.record(asker);
      return answer(out);
    });
  };
}

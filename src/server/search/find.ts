// SC8 to SC11, SR1 to SR8, SR11 to SR15 (the-shell-screens.md, the-search.md):
// `POST /api/v1/search` with `{ q, limit?, in?, first_in?, under?, type?, updated_since? }` finds atoms by name, text, or both, best first,
// among what the one who asks may see as Files shows it. A session with its guard, or a personal token or
// agent key naming `atom.get` (unbound or place-scoped); never the guest, never an app frame token (SH18),
// which is told nothing above its place. Rate-limited per principal per Atom (SR11).

import { AtomError, NAME_LIMIT, type FoundAtom, type FoundHow, type Id, type JsonObject, type MatchRange, type SearchIn } from "../../../contract/model";
import { englishFormQueryPlan, reduceSearchWords, type EnglishFormPlan } from "../../kernel/english";
import { strip, wordsOf } from "../../kernel/fold";
import type { FindFilters, FindRankBudget, Kernel, KernelReader, Place } from "../../kernel/kernel";
import { parseStrictIsoTimestamp, partialNeedOf, searchBounds } from "../../kernel/search-rank";
import { buildPassage, isMarkdownAtomType, matchPartialNameIn, SEARCH_WORDS_MAX, type SearchPath } from "../../kernel/text";
import type { AgentReads } from "../agents/reads";
import type { Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { directoryOf } from "../directory";
import { readSupersededForPage } from "../links/superseded";
import { ListingGate, listingGateParams, withListingGate } from "../list-gate";
import { SIGN_IN_SETTINGS_URN } from "../mcp/bans";
import { isPlaceScoped, placesOf } from "../places";
import { answer, type Handler } from "../serve";
import { searchAlso } from "./predicate";

/** SR11: at most ten searches a second per principal per Atom (sessions and personal tokens share; each agent counted apart). */
export const SEARCHES_PER_SECOND = 10;
const SEARCH_WINDOW_MS = 1000;
const USERS_COUNTED_AT_MOST = 100_000;

/** SR11, MC10, AG17: per-principal key for search rate limiting (each agent counted apart from its owner). */
export function searchPrincipalOf(asker: Asker): string {
  return asker.agent !== undefined ? `agent:${asker.agent.id}` : `user:${asker.user}`;
}

/** What a search answers of an atom: its identity, way, how it was found, matched UTF-16 ranges, passage, and optional Markdown heading or name ranges for text. */
export interface SearchSeen {
  id: Id;
  name: string;
  type: string;
  path: Id[];
  names: string[];
  found: FoundHow;
  matched: MatchRange[];
  name_matched?: MatchRange[];
  passage?: string;
  heading?: string;
  heading_matched?: MatchRange[];
  superseded?: true;
}

export type SearchOutcome =
  | { atoms: SearchSeen[]; more: boolean; partial?: true }
  | { atoms: SearchSeen[]; inside: number; inside_more: boolean; more: boolean; partial?: true };

/** SR11: sliding-window per-principal rate limiter (one per Atom instance). */
export class SearchRate {
  readonly #stamps = new Map<string, number[]>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  /** Refuses with `search.too_many` and wait seconds when the principal already made 10 searches in the last second. */
  take(principal: string): void {
    const now = this.#now();
    const cutoff = now - SEARCH_WINDOW_MS;
    const prev = this.#stamps.get(principal);
    // Drop expired entries and any future-skewed entries if the wall clock stepped backward.
    const kept = prev === undefined ? [] : prev.filter(at => at > cutoff && at <= now);
    if (kept.length >= SEARCHES_PER_SECOND) {
      this.#stamps.delete(principal);
      this.#stamps.set(principal, kept);
      const wait = Math.max(1, Math.ceil((kept[0]! + SEARCH_WINDOW_MS - now) / 1000));
      throw new AtomError("search.too_many", String(wait));
    }
    kept.push(now);
    this.#stamps.delete(principal);
    this.#stamps.set(principal, kept);
    if (this.#stamps.size > USERS_COUNTED_AT_MOST) {
      for (const [key, list] of this.#stamps) {
        if (this.#stamps.size <= USERS_COUNTED_AT_MOST / 2) break;
        if (list.length === 0 || list[list.length - 1]! <= cutoff || this.#stamps.size > USERS_COUNTED_AT_MOST) {
          this.#stamps.delete(key);
        } else {
          break;
        }
      }
    }
  }
}

/** SC8, SR6, SR13, SR15: the body, `{ q, limit?, in?, first_in?, under?, type?, updated_since? }`; anything else is `input.invalid`. */
function saidBy(body: JsonObject): {
  q: string;
  limit: number | undefined;
  in: SearchIn;
  first_in: Id | undefined;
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
  let normalizedSince: string | undefined;
  if (body.updated_since !== undefined) {
    if (typeof body.updated_since !== "string") {
      throw new AtomError("input.invalid", "updated_since: a valid ISO-8601 timestamp with timezone");
    }
    const parsed = parseStrictIsoTimestamp(body.updated_since);
    if (parsed === null) {
      throw new AtomError("input.invalid", "updated_since: a valid ISO-8601 timestamp with timezone");
    }
    normalizedSince = parsed;
  }
  if (
    !keys.every(
      key =>
        key === "q" ||
        key === "limit" ||
        key === "in" ||
        key === "first_in" ||
        key === "under" ||
        key === "type" ||
        key === "updated_since",
    ) ||
    typeof body.q !== "string" ||
    (body.limit !== undefined && typeof body.limit !== "number") ||
    (body.in !== undefined && body.in !== "names" && body.in !== "text" && body.in !== "all") ||
    (body.first_in !== undefined && !validFolderId(body.first_in)) ||
    (body.under !== undefined && !validFolderId(body.under)) ||
    (body.first_in !== undefined && body.under !== undefined) ||
    (body.type !== undefined && !validType(body.type))
  ) {
    throw new AtomError(
      "input.invalid",
      "{ q, limit?, in?, first_in?, under?, type?, updated_since? }: invalid search parameters (under cannot be combined with first_in)",
    );
  }
  return {
    q: body.q,
    limit: body.limit as number | undefined,
    in: (body.in as SearchIn | undefined) ?? "all",
    first_in: body.first_in as Id | undefined,
    under: body.under as Id | undefined,
    type: body.type as string | undefined,
    updated_since: normalizedSince,
  };
}

/** SC8, SR14: who may search: a session, or a personal token / agent key naming `atom.get` (unbound or place-scoped); never the guest or an app frame token (SH10, SH18). */
export function searching(asker: Asker): void {
  if (asker.how === "guest") throw new AtomError("permission.denied", "atom.get");
  if (
    asker.how === "token" &&
    (asker.scope === undefined || asker.scope.app !== undefined || !asker.scope.permissions.includes("atom.get"))
  ) {
    throw new AtomError("permission.denied", "atom.get");
  }
}

/**
 * Resolves ancestor names (without reading ancestor docs), clipping `path` and `names` to the
 * caller's highest readable place (SR14) or own directory (SC10), and for text matches extracts
 * the bounded SR8 passage and UTF-16 `matched` ranges from the already-read `atom.doc` (SR11).
 */
async function seenOf(
  kernel: KernelReader,
  atoms: FoundAtom[],
  own: Id | undefined,
  qWords: readonly string[],
  formPlan: EnglishFormPlan | null,
  placeIds?: ReadonlySet<Id> | null,
  exact = false,
  partial = false,
  within: SearchIn = "all",
): Promise<SearchSeen[]> {
  const known = new Map<Id, string>(atoms.map(atom => [atom.id, atom.name]));
  const pathsByType = new Map<string, SearchPath[]>();
  const pathsFor = async (type: string): Promise<SearchPath[]> => {
    let cached = pathsByType.get(type);
    if (cached === undefined) {
      cached = await kernel.searchPathsOf(type);
      pathsByType.set(type, cached);
    }
    return cached;
  };

  const out: SearchSeen[] = [];
  for (const atom of atoms) {
    let path: Id[];
    if (placeIds !== null && placeIds !== undefined) {
      if (exact) {
        path = [atom.id];
      } else {
        const first = atom.path.findIndex(id => placeIds.has(id));
        path = first === -1 || first === atom.path.length - 1 ? [atom.id] : atom.path.slice(first);
      }
    } else {
      const at = own === undefined ? -1 : atom.path.indexOf(own);
      path = at === -1 ? atom.path : atom.path.slice(at);
    }
    const names: string[] = [];
    for (const id of path) {
      let name = known.get(id);
      if (name === undefined) {
        name = (await kernel.place(id))?.name ?? "";
        known.set(id, name);
      }
      names.push(name);
    }
    if (atom.found === "text") {
      const { passage, matched, heading, heading_matched } = buildPassage(atom.doc, await pathsFor(atom.type), qWords, {
        isMarkdown: isMarkdownAtomType(atom.type),
        formPlan,
        partial,
      });
      const nameMatched = partial && within !== "text" ? matchPartialNameIn(atom.name, qWords) : [];
      out.push({
        id: atom.id,
        name: atom.name,
        type: atom.type,
        path,
        names,
        found: "text",
        matched,
        ...(nameMatched.length > 0 ? { name_matched: nameMatched } : {}),
        passage,
        ...(heading !== undefined ? { heading, heading_matched } : {}),
      });
    } else {
      out.push({ id: atom.id, name: atom.name, type: atom.type, path, names, found: atom.found, matched: atom.matched });
    }
  }
  return out;
}

export interface RunSearchOptions {
  q: string;
  limit?: number;
  in: SearchIn;
  first_in?: Id;
  under?: Id;
  type?: string;
  updated_since?: string;
  excludeSignIn: boolean;
}

/** SR13, SR14, SR15, W3, W14: validates `first_in` or `under` before any index or word-count work. */
export async function validateFolderTarget(
  tx: KernelReader,
  asker: Asker,
  also: (place: Place) => boolean | Promise<boolean>,
  own: Id | undefined,
  folderId: Id,
  placeIds?: ReadonlySet<Id>,
  exact = false,
): Promise<Place> {
  const notFound = async (): Promise<never> => {
    const sys = await tx.placeByUrn("system");
    if (sys !== null) await tx.can(asker.user, "atom.get", sys.id);
    throw new AtomError("atom.not_found");
  };
  const target = await tx.place(folderId);
  if (target === null) return await notFound();
  const ids = target.path.split("/");
  let start: number;
  if (placeIds !== undefined) {
    start = ids.findIndex(id => placeIds.has(id));
    if (start === -1 || (exact && target.id !== ids[start])) {
      return await notFound();
    }
  } else {
    start = own === undefined ? 0 : Math.max(0, ids.indexOf(own));
  }
  if (!(await tx.can(asker.user, "atom.get", target.id)) || !(await also(target))) {
    throw new AtomError("atom.not_found");
  }
  for (const id of ids.slice(start, -1)) {
    const at = await tx.place(id);
    if (at === null || !(await tx.can(asker.user, "atom.get", at.id)) || !(await also(at))) {
      throw new AtomError("atom.not_found");
    }
  }
  return target;
}

/** SC8, SC10, SR6, SR8, SR12 to SR15, W14, A33, AG2, AG3, MC8: shared search execution for HTTP and MCP. */
export async function runSearch(tx: KernelReader, asker: Asker, opts: RunSearchOptions): Promise<SearchOutcome> {
  if (opts.first_in !== undefined && opts.under !== undefined) {
    throw new AtomError("input.invalid", "under cannot be combined with first_in");
  }
  // SC10, SR12, W14: nothing at or below a secret folder (nor a grant list governing one under `rbac`),
  // whatever the index holds; A33: of a token, what it may get, on the atom and every atom on its way.
  // AG3, MC8: `settings/sign-in` is not there to an agent (or any `/mcp` caller).
  const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn: opts.excludeSignIn });
  // SC10, UX9, SR3: the asker's own directory, found here from who asks, never from the request.
  const own = (await directoryOf(tx, asker.user))?.id;
  const qWords = reduceSearchWords(wordsOf(strip(opts.q.trim())), SEARCH_WORDS_MAX).words;
  const formPlan = opts.in !== "names" && qWords.length > 0 ? englishFormQueryPlan(opts.q, qWords) : null;
  // SR11, SR16: one shared doc/byte ranking budget over the whole search (including both parts of `first_in`).
  const rankBudget: FindRankBudget = {
    docsLeft: searchBounds.rankDocsMost,
    bytesLeft: searchBounds.rankBytesMost,
  };
  const filters: FindFilters = {
    ...(opts.type !== undefined ? { type: opts.type } : {}),
    ...(opts.updated_since !== undefined ? { updatedSince: opts.updated_since } : {}),
    rankBudget,
  };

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
  const ask = (scope?: { under: Id } | { outside: Id }, partialMode?: "auto" | "never" | "only") => {
    const place = scope !== undefined ? (base ? { ...scope, ...base } : scope) : base;
    const reqFilters = partialMode !== undefined ? { ...filters, partial: partialMode } : filters;
    return tx.findAs(asker.user, "atom.get", opts.q, opts.limit, also, own, opts.in, place, reqFilters);
  };
  const seen = async (atoms: FoundAtom[], partial = false): Promise<SearchSeen[]> => {
    const items = await seenOf(tx, atoms, own, qWords, formPlan, placeIds, exact, partial, opts.in);
    if (items.length === 0) return items;
    const sup = await readSupersededForPage(
      tx,
      asker,
      items.map(i => i.id),
      { excludeSignIn: opts.excludeSignIn, own, placeIds, exact },
    );
    if (sup.byTarget.size === 0) return items;
    return items.map(item => (sup.byTarget.has(item.id) ? { ...item, superseded: true as const } : item));
  };

  if (opts.under !== undefined) {
    const target = await validateFolderTarget(tx, asker, also, own, opts.under, placeIds, exact);
    const { atoms, more, partial } = await ask({ under: target.id });
    return { atoms: await seen(atoms, partial === true), more, ...(partial ? { partial: true as const } : {}) };
  }
  if (opts.first_in === undefined) {
    const { atoms, more, partial } = await ask();
    return { atoms: await seen(atoms, partial === true), more, ...(partial ? { partial: true as const } : {}) };
  }
  const target = await validateFolderTarget(tx, asker, also, own, opts.first_in, placeIds, exact);
  // SR13, SR6: decide partial fallback for both parts together so a partial part never steals
  // reading budget from a full match or marks a full match partial.
  const insideFull = await ask({ under: target.id }, "never");
  const outsideFull = await ask({ outside: target.id }, "never");
  if (insideFull.atoms.length > 0 || outsideFull.atoms.length > 0) {
    const insideSeen = await seen(insideFull.atoms, false);
    const outsideSeen = await seen(outsideFull.atoms, false);
    return {
      atoms: [...insideSeen, ...outsideSeen],
      inside: insideFull.atoms.length,
      inside_more: insideFull.more,
      more: outsideFull.more,
    };
  }
  const canPartial = /\s/.test(opts.q.trim()) && partialNeedOf(new Set(qWords).size) !== null;
  if (!canPartial) {
    return {
      atoms: [],
      inside: 0,
      inside_more: insideFull.more,
      more: outsideFull.more,
    };
  }
  const insidePart = !insideFull.more ? await ask({ under: target.id }, "only") : { atoms: [], more: false };
  const outsidePart = !outsideFull.more ? await ask({ outside: target.id }, "only") : { atoms: [], more: false };
  const insideSeen = await seen(insidePart.atoms, insidePart.partial === true);
  const outsideSeen = await seen(outsidePart.atoms, outsidePart.partial === true);
  const anyPartial = insidePart.partial === true || outsidePart.partial === true;
  return {
    atoms: [...insideSeen, ...outsideSeen],
    inside: insidePart.atoms.length,
    inside_more: insideFull.more || insidePart.more,
    more: outsideFull.more || outsidePart.more,
    ...(anyPartial ? { partial: true as const } : {}),
  };
}

/** `POST /api/v1/search`. */
export function search(
  kernel: Kernel,
  askerOf: AskerOf,
  guard: Guard,
  now?: () => number,
  sharedRate?: SearchRate,
  agentReads?: AgentReads,
  listGate: ListingGate = new ListingGate(),
): Handler {
  const rate = sharedRate ?? new SearchRate(now);
  return async req => {
    const asker = await askerOf(req);
    searching(asker);
    // W11: a session's search comes from Atom's own pages, with the guard.
    guard(req, asker);
    const said = saidBy(await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large"));
    // SR11: ten searches a second per principal per Atom (each agent counted apart from its owner).
    rate.take(searchPrincipalOf(asker));
    const gateTarget = listingGateParams(asker, req);
    return await withListingGate(listGate, gateTarget, req.signal, async () => {
      const found = await kernel.reading(tx =>
        runSearch(tx, asker, {
          q: said.q,
          limit: said.limit,
          in: said.in,
          first_in: said.first_in,
          under: said.under,
          type: said.type,
          updated_since: said.updated_since,
          excludeSignIn: asker.agent !== undefined,
        }),
      );
      agentReads?.record(asker);
      return answer(found);
    });
  };
}

// SC8 to SC11, SR1 to SR8, SR11 to SR14 (the-shell-screens.md, the-search.md):
// `POST /api/v1/search` with `{ q, limit?, in?, first_in? }` finds atoms by name, text, or both, best first,
// among what the one who asks may see as Files shows it. A session with its guard, or a personal token or
// agent key naming `atom.get` (unbound or place-scoped); never the guest, never an app frame token (SH18),
// which is told nothing above its place. Rate-limited per principal per Atom (SR11).

import { AtomError, type FoundAtom, type FoundHow, type Id, type JsonObject, type MatchRange, type SearchIn } from "../../../contract/model";
import { strip, wordsOf } from "../../kernel/fold";
import type { Kernel, KernelReader } from "../../kernel/kernel";
import { buildPassage, type SearchPath } from "../../kernel/text";
import type { AgentReads } from "../agents/reads";
import type { Asker } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { directoryOf } from "../directory";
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

/** What a search answers of an atom: its identity, way, how it was found, matched UTF-16 ranges, and passage for text. */
export interface SearchSeen {
  id: Id;
  name: string;
  type: string;
  path: Id[];
  names: string[];
  found: FoundHow;
  matched: MatchRange[];
  passage?: string;
}

export type SearchOutcome =
  | { atoms: SearchSeen[]; more: boolean }
  | { atoms: SearchSeen[]; inside: number; inside_more: boolean; more: boolean };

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

/** SC8, SR6, SR13: the body, `{ q, limit?, in?, first_in? }`; anything else is `input.invalid`. */
function saidBy(body: JsonObject): { q: string; limit: number | undefined; in: SearchIn; first_in: Id | undefined } {
  const keys = Object.keys(body);
  if (
    !keys.every(key => key === "q" || key === "limit" || key === "in" || key === "first_in") ||
    typeof body.q !== "string" ||
    (body.limit !== undefined && typeof body.limit !== "number") ||
    (body.in !== undefined && body.in !== "names" && body.in !== "text" && body.in !== "all") ||
    (body.first_in !== undefined && (typeof body.first_in !== "string" || body.first_in.length === 0 || /[\u0000-\u001f\u007f]/.test(body.first_in)))
  ) {
    throw new AtomError("input.invalid", "{ q, limit?, in?, first_in? }: the text looked for, how many at most, where to look, and an optional folder to show first");
  }
  return {
    q: body.q,
    limit: body.limit as number | undefined,
    in: (body.in as SearchIn | undefined) ?? "all",
    first_in: body.first_in as Id | undefined,
  };
}

/** SC8, SR14: who may search: a session, or a personal token / agent key naming `atom.get` (unbound or place-scoped); never the guest or an app frame token (SH10, SH18). */
function searching(asker: Asker): void {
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
  placeIds?: ReadonlySet<Id> | null,
  exact = false,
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
      const { passage, matched } = buildPassage(atom.doc, await pathsFor(atom.type), qWords);
      out.push({ id: atom.id, name: atom.name, type: atom.type, path, names, found: "text", matched, passage });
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
  excludeSignIn: boolean;
}

/** SC8, SC10, SR6, SR8, SR12 to SR14, W14, A33, AG2, AG3, MC8: shared search execution for HTTP and MCP. */
export async function runSearch(tx: KernelReader, asker: Asker, opts: RunSearchOptions): Promise<SearchOutcome> {
  // SC10, SR12, W14: nothing at or below a secret folder (nor a grant list governing one under `rbac`),
  // whatever the index holds; A33: of a token, what it may get, on the atom and every atom on its way.
  // AG3, MC8: `settings/sign-in` is not there to an agent (or any `/mcp` caller).
  const also = await searchAlso(tx, { scope: asker.scope, excludeSignIn: opts.excludeSignIn });
  // SC10, UX9, SR3: the asker's own directory, found here from who asks, never from the request.
  const own = (await directoryOf(tx, asker.user))?.id;
  const qWords = wordsOf(strip(opts.q.trim()));

  if (isPlaceScoped(asker)) {
    const signInId = opts.excludeSignIn ? ((await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null) : null;
    const places = await placesOf(
      tx,
      asker,
      signInId === null ? undefined : p => p.id === signInId || p.path.includes(signInId),
    );
    const placeIds = new Set(places.map(p => p.id));
    const placeIdList = places.map(p => p.id);
    const exact = asker.scope?.exact === true;

    if (opts.first_in === undefined) {
      const { atoms, more } = await tx.findAs(asker.user, "atom.get", opts.q, opts.limit, also, own, opts.in, {
        places: placeIdList,
        exact,
      });
      return { atoms: await seenOf(tx, atoms, own, qWords, placeIds, exact), more };
    }

    // SR13, SR14, W3, W14: verify `first_in` lies at or below a live place (and equals one for `exact: true`),
    // and check `first_in` and ancestors back to that place before any search index is read.
    const notFound = async (): Promise<never> => {
      const sys = await tx.placeByUrn("system");
      if (sys !== null) await tx.can(asker.user, "atom.get", sys.id);
      throw new AtomError("atom.not_found");
    };
    const target = await tx.place(opts.first_in);
    if (target === null) await notFound();
    const ids = target!.path.split("/");
    const start = ids.findIndex(id => placeIds.has(id));
    if (start === -1 || (exact && target!.id !== ids[start])) {
      await notFound();
    }
    if (!(await tx.can(asker.user, "atom.get", target!.id)) || !(await also(target!))) {
      throw new AtomError("atom.not_found");
    }
    for (const id of ids.slice(start, -1)) {
      const at = await tx.place(id);
      if (at === null || !(await tx.can(asker.user, "atom.get", at.id)) || !(await also(at))) {
        throw new AtomError("atom.not_found");
      }
    }
    const insideRes = await tx.findAs(asker.user, "atom.get", opts.q, opts.limit, also, own, opts.in, {
      under: target!.id,
      places: placeIdList,
      exact,
    });
    const outsideRes = await tx.findAs(asker.user, "atom.get", opts.q, opts.limit, also, own, opts.in, {
      outside: target!.id,
      places: placeIdList,
      exact,
    });
    return {
      atoms: await seenOf(tx, [...insideRes.atoms, ...outsideRes.atoms], own, qWords, placeIds, exact),
      inside: insideRes.atoms.length,
      inside_more: insideRes.more,
      more: outsideRes.more,
    };
  }

  if (opts.first_in === undefined) {
    const { atoms, more } = await tx.findAs(asker.user, "atom.get", opts.q, opts.limit, also, own, opts.in);
    return { atoms: await seenOf(tx, atoms, own, qWords), more };
  }
  // SR13, W3, W14: check `first_in` and every atom above it before any search index is read.
  // Missing, unreadable, secret, governed-secret, and agent `settings/sign-in` share one 404.
  const target = await tx.place(opts.first_in);
  if (target === null) {
    const sys = await tx.placeByUrn("system");
    if (sys !== null) await tx.can(asker.user, "atom.get", sys.id);
    throw new AtomError("atom.not_found");
  }
  if (!(await tx.can(asker.user, "atom.get", target.id)) || !(await also(target))) {
    throw new AtomError("atom.not_found");
  }
  const ids = target.path.split("/");
  const start = own === undefined ? 0 : Math.max(0, ids.indexOf(own));
  for (const id of ids.slice(start, -1)) {
    const at = await tx.place(id);
    if (at === null || !(await tx.can(asker.user, "atom.get", at.id)) || !(await also(at))) {
      throw new AtomError("atom.not_found");
    }
  }
  const insideRes = await tx.findAs(asker.user, "atom.get", opts.q, opts.limit, also, own, opts.in, { under: target.id });
  const outsideRes = await tx.findAs(asker.user, "atom.get", opts.q, opts.limit, also, own, opts.in, { outside: target.id });
  return {
    atoms: await seenOf(tx, [...insideRes.atoms, ...outsideRes.atoms], own, qWords),
    inside: insideRes.atoms.length,
    inside_more: insideRes.more,
    more: outsideRes.more,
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
          excludeSignIn: asker.agent !== undefined,
        }),
      );
      agentReads?.record(asker);
      return answer(found);
    });
  };
}

// SC8 to SC11, SR1 to SR8, SR11 to SR13 (the-shell-screens.md, the-search.md):
// `POST /api/v1/search` with `{ q, limit?, in?, first_in? }` finds atoms by name, text, or both, best first,
// among what the one who asks may see as Files shows it. A person's request: a session with its
// guard, or a token of theirs that names `atom.get` and no atoms; never the guest, never an app's
// token (SH18), which is told nothing above its place. Rate-limited per user per Atom (SR11).

import { AtomError, type FoundAtom, type FoundHow, type Id, type JsonObject, type MatchRange, type SearchIn } from "../../../contract/model";
import { strip, wordsOf } from "../../kernel/fold";
import type { Kernel, KernelReader, Place } from "../../kernel/kernel";
import { buildPassage, type SearchPath } from "../../kernel/text";
import type { AgentReads } from "../agents/reads";
import type { Asker } from "../asker";
import { SECRET_FOLDERS, type AskerOf } from "../atoms";
import { bodyOf, type Guard, OTHER_BODY_LIMIT } from "../changes";
import { directoryOf } from "../directory";
import { ListingGate, listingGateParams, withListingGate } from "../list-gate";
import { answer, type Handler } from "../serve";

/** SR11: at most ten searches a second per user per Atom, across all sessions and tokens. */
export const SEARCHES_PER_SECOND = 10;
const SEARCH_WINDOW_MS = 1000;
const USERS_COUNTED_AT_MOST = 100_000;

/** What a search answers of an atom: its identity, way, how it was found, matched UTF-16 ranges, and passage for text. */
interface Seen {
  id: Id;
  name: string;
  type: string;
  path: Id[];
  names: string[];
  found: FoundHow;
  matched: MatchRange[];
  passage?: string;
}

/** SR11: sliding-window per-user rate limiter (one per Atom instance). */
export class SearchRate {
  readonly #stamps = new Map<Id, number[]>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  /** Refuses with `search.too_many` and wait seconds when the user already made 10 searches in the last second. */
  take(user: Id): void {
    const now = this.#now();
    const cutoff = now - SEARCH_WINDOW_MS;
    const prev = this.#stamps.get(user);
    // Drop expired entries and any future-skewed entries if the wall clock stepped backward.
    const kept = prev === undefined ? [] : prev.filter(at => at > cutoff && at <= now);
    if (kept.length >= SEARCHES_PER_SECOND) {
      this.#stamps.delete(user);
      this.#stamps.set(user, kept);
      const wait = Math.max(1, Math.ceil((kept[0]! + SEARCH_WINDOW_MS - now) / 1000));
      throw new AtomError("search.too_many", String(wait));
    }
    kept.push(now);
    this.#stamps.delete(user);
    this.#stamps.set(user, kept);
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

/** SC8: who may search: a person, in a session or by a token of theirs that names atom.get and no atoms. */
function searching(asker: Asker): void {
  if (asker.how === "guest") throw new AtomError("permission.denied", "atom.get");
  if (asker.how === "token" && (asker.scope === undefined || asker.scope.atoms !== null || !asker.scope.permissions.includes("atom.get"))) {
    throw new AtomError("permission.denied", "atom.get");
  }
}

/**
 * Resolves ancestor names (without reading ancestor docs) and, for text matches, extracts the
 * bounded SR8 passage and UTF-16 `matched` ranges from the already-read `atom.doc` (SR11).
 */
async function seenOf(kernel: KernelReader, atoms: FoundAtom[], own: Id | undefined, qWords: readonly string[]): Promise<Seen[]> {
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

  const out: Seen[] = [];
  for (const atom of atoms) {
    const at = own === undefined ? -1 : atom.path.indexOf(own);
    const path = at === -1 ? atom.path : atom.path.slice(at);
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
    // SR11: ten searches a second per user per Atom, across all sessions and tokens.
    rate.take(asker.user);
    const gateTarget = listingGateParams(asker, req);
    return await withListingGate(listGate, gateTarget, req.signal, async () => {
      const found = await kernel.reading(async tx => {
        // SC10, SR12, W14: nothing at or below a secret folder (nor a grant list governing one under `rbac`),
        // whatever the index holds; A33: of a token, what it may get, on the atom and every atom on its way.
        const secretPlaces: Place[] = [];
        for (const urn of SECRET_FOLDERS) {
          const place = await tx.placeByUrn(urn);
          if (place !== null) secretPlaces.push(place);
        }
        const secretIds = new Set(secretPlaces.map(place => place.id));
        const rbac = await tx.placeByUrn("rbac");
        const underSecret = (path: string): boolean => secretPlaces.some(folder => path === folder.path || path.startsWith(`${folder.path}/`));
        const governedSecret = async (place: Place): Promise<boolean> => {
          if (rbac === null) return false;
          const prefix = `${rbac.path}/`;
          if (!place.path.startsWith(prefix)) return false;
          const rest = place.path.slice(prefix.length);
          const listId = rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : rest;
          const list = listId === place.id ? place : await tx.place(listId);
          if (list === null || list.type !== "atom.rbac") return false;
          const target = await tx.place(list.name);
          return target !== null && underSecret(target.path);
        };
        const scope = asker.scope;
        // AG3, MC8: `settings/sign-in` is not there to an agent.
        const signIn = asker.agent === undefined ? null : await tx.placeByUrn("settings/sign-in");
        const also = async (place: Place): Promise<boolean> =>
          !secretIds.has(place.id) &&
          !(signIn !== null && (place.path === signIn.path || place.path.startsWith(`${signIn.path}/`))) &&
          !(await governedSecret(place)) &&
          (scope === undefined || scope.permissions.includes(place.system ? "system.get" : "atom.get"));
        // SC10, UX9, SR3: the asker's own directory, found here from who asks, never from the request.
        const own = (await directoryOf(tx, asker.user))?.id;
        const qWords = wordsOf(strip(said.q.trim()));
        if (said.first_in === undefined) {
          const { atoms, more } = await tx.findAs(asker.user, "atom.get", said.q, said.limit, also, own, said.in);
          return { atoms: await seenOf(tx, atoms, own, qWords), more };
        }
        // SR13, W3, W14: check `first_in` and every atom above it before any search index is read.
        // Missing, unreadable, secret, governed-secret, and agent `settings/sign-in` share one 404.
        const target = await tx.place(said.first_in);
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
        const insideRes = await tx.findAs(asker.user, "atom.get", said.q, said.limit, also, own, said.in, { under: target.id });
        const outsideRes = await tx.findAs(asker.user, "atom.get", said.q, said.limit, also, own, said.in, { outside: target.id });
        return {
          atoms: await seenOf(tx, [...insideRes.atoms, ...outsideRes.atoms], own, qWords),
          inside: insideRes.atoms.length,
          inside_more: insideRes.more,
          more: outsideRes.more,
        };
      });
      agentReads?.record(asker);
      return answer(found);
    });
  };
}

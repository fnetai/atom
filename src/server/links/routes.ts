// GR4, GR5 (d5): HTTP routes for `GET /api/v1/atoms/:id/{links,backlinks,related}`.
// Uses a separate `SearchRate` instance (`LinksRate`, 10/s per principal) so opening Info while
// typing in Search never triggers 429, plus the shared `ListingGate` and `agentReads`.

import { AtomError } from "../../../contract/model";
import type { EdgeKind } from "../../kernel/edges";
import type { Kernel } from "../../kernel/kernel";
import type { AgentReads } from "../agents/reads";
import type { AskerOf } from "../atoms";
import { ListingGate, listingGateParams, withListingGate } from "../list-gate";
import { SearchRate, searchPrincipalOf } from "../search/find";
import { answer, type Handler, type Params, type Routes } from "../serve";
import {
  assertLinksCaller,
  BACKLINKS_LIMIT_DEFAULT,
  BACKLINKS_LIMIT_MAX,
  readBacklinks,
  readOutgoingLinks,
  readRelated,
  readTagNotes,
  readTags,
  RELATED_LIMIT_DEFAULT,
  RELATED_LIMIT_MAX,
  TAG_NOTES_LIMIT_DEFAULT,
  TAG_NOTES_LIMIT_MAX,
  TAGS_LIMIT_DEFAULT,
  TAGS_LIMIT_MAX,
} from "./read";

function parseLimit(raw: string | null, fallback: number, max: number): number {
  if (raw === null) return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new AtomError("input.invalid", `limit must be an integer between 1 and ${max}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new AtomError("input.invalid", `limit must be an integer between 1 and ${max}`);
  }
  return n;
}

function parseKind(raw: string | null): EdgeKind | undefined {
  if (raw === null) return undefined;
  if (raw === "link" || raw === "quote" || raw === "supersedes" || raw === "ref" || raw === "trigger") return raw;
  throw new AtomError("input.invalid", "kind must be link, quote, supersedes, ref, or trigger");
}

function parseBool(raw: string | null, name: string): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new AtomError("input.invalid", `${name} must be true or false`);
}

function parseAllowedQuery(url: URL, allowed: readonly string[]): URLSearchParams {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key)) throw new AtomError("input.invalid", `unknown query parameter: ${key}`);
  }
  return url.searchParams;
}

export function linkRoutes(
  kernel: Kernel,
  askerOf: AskerOf,
  linksRate: SearchRate,
  agentReads?: AgentReads,
  listGate: ListingGate = new ListingGate(),
): Routes {
  const wrap = (
    work: (req: Request, params: Params, asker: Awaited<ReturnType<AskerOf>>) => Promise<Response>,
  ): Handler => async (req, params) => {
    const asker = await askerOf(req);
    assertLinksCaller(asker);
    linksRate.take(searchPrincipalOf(asker));
    const gateTarget = listingGateParams(asker, req);
    return await withListingGate(listGate, gateTarget, req.signal, () => work(req, params, asker));
  };

  return {
    "/api/v1/atoms/:id/links": {
      GET: wrap(async (req, { id }, asker) => {
        const sp = parseAllowedQuery(new URL(req.url), ["kind"]);
        const kind = parseKind(sp.get("kind"));
        const result = await kernel.reading(tx =>
          readOutgoingLinks(tx, asker, id!, { excludeSignIn: asker.agent !== undefined, kind }),
        );
        agentReads?.record(asker);
        return answer(result);
      }),
    },
    "/api/v1/atoms/:id/backlinks": {
      GET: wrap(async (req, { id }, asker) => {
        const sp = parseAllowedQuery(new URL(req.url), ["limit", "kind"]);
        const limit = parseLimit(sp.get("limit"), BACKLINKS_LIMIT_DEFAULT, BACKLINKS_LIMIT_MAX);
        const kind = parseKind(sp.get("kind"));
        const result = await kernel.reading(tx =>
          readBacklinks(tx, asker, id!, { excludeSignIn: asker.agent !== undefined, limit, kind }),
        );
        agentReads?.record(asker);
        return answer(result);
      }),
    },
    "/api/v1/atoms/:id/related": {
      GET: wrap(async (req, { id }, asker) => {
        const sp = parseAllowedQuery(new URL(req.url), ["limit", "beyond"]);
        const limit = parseLimit(sp.get("limit"), RELATED_LIMIT_DEFAULT, RELATED_LIMIT_MAX);
        const beyond = parseBool(sp.get("beyond"), "beyond");
        const result = await kernel.reading(tx =>
          readRelated(tx, asker, id!, { excludeSignIn: asker.agent !== undefined, limit, beyond }),
        );
        agentReads?.record(asker);
        return answer(result);
      }),
    },
    "/api/v1/tags": {
      GET: wrap(async (req, _params, asker) => {
        const sp = parseAllowedQuery(new URL(req.url), ["prefix", "limit", "under"]);
        const limit = parseLimit(sp.get("limit"), TAGS_LIMIT_DEFAULT, TAGS_LIMIT_MAX);
        const prefix = sp.get("prefix") ?? undefined;
        const under = sp.get("under") ?? undefined;
        const result = await kernel.reading(tx =>
          readTags(tx, asker, { excludeSignIn: asker.agent !== undefined, prefix, limit, under }),
        );
        agentReads?.record(asker);
        return answer(result);
      }),
    },
    "/api/v1/tags/notes": {
      GET: wrap(async (req, _params, asker) => {
        const sp = parseAllowedQuery(new URL(req.url), ["tag", "limit", "under"]);
        const tag = sp.get("tag");
        if (tag === null) throw new AtomError("input.invalid", "tag query parameter is required");
        const limit = parseLimit(sp.get("limit"), TAG_NOTES_LIMIT_DEFAULT, TAG_NOTES_LIMIT_MAX);
        const under = sp.get("under") ?? undefined;
        const result = await kernel.reading(tx =>
          readTagNotes(tx, asker, tag, { excludeSignIn: asker.agent !== undefined, limit, under }),
        );
        agentReads?.record(asker);
        return answer(result);
      }),
    },
  };
}

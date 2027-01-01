// MC5, MC8, MC9 (Parts 1 & 2 — Read, Write, and Flow tools): static compile-time tool catalog and
// handlers delegating to the exact same kernel queries, shared `changes.ts` domain helpers, internal
// gateway flow resolver/executor, W14/W3/P18/A33 permission checks, SR11 search rate limiter, and
// W7 list-only shaping as `/api/v1`, plus MC8 hard security bans and MC9 untrusted-content framing.

import {
  AtomError,
  NAME_LIMIT,
  PAGE_LIMIT,
  type Atom,
  type Id,
  type JsonObject,
  type PageAs,
  type PageRequest,
  type SearchIn,
} from "../../../contract/model";
import type { BinLimits } from "../../kernel/format14";
import type { AgentTrailLimits, Kernel, KernelReader } from "../../kernel/kernel";
import { parseStrictIsoTimestamp } from "../../kernel/search-rank";
import { AppRefusal } from "../apps/refusal";
import { may, within, writingAs, type Asker, type Scope } from "../asker";
import { out, readable } from "../atoms";
import { createAtom, mayDo, moveAtom, removeAtom, updateAtom, type HoldContext } from "../changes";
import { copyAtom, openCopyGuard, withCopyGuard, type CopyGuard } from "../copy";
import { ListAborted, ListingGate, listingGateParams } from "../list-gate";
import type { Flows } from "../flows/pool";
import { BODY_BYTES, NAME_BYTES, NAMES_AT_MOST, PARTS_AT_MOST, VALUE_BYTES } from "../flows/request";
import { resolveGatewayFlow, runGatewayFlow } from "../gateway/answers";
import { ranBy } from "../gateway/flow";
import { isHostName, type Names } from "../gateway/names";
import { gatewayOf, kindOf, OPEN } from "../gateway/places";
import { AddressRefusal } from "../gateway/refusal";
import { METHODS, servesOf, type Method } from "../gateway/serves";
import { hostNamed, PARTS_DEEP, partsOf } from "../gateway/walk";
import type { Gateway } from "../gateway/written";
import type { Runs } from "../runs/open";
import { runSearch, SearchRate, searchPrincipalOf } from "../search/find";
import {
  BACKLINKS_LIMIT_DEFAULT,
  BACKLINKS_LIMIT_MAX,
  readBacklinks,
  readRelated,
  RELATED_LIMIT_DEFAULT,
  RELATED_LIMIT_MAX,
} from "../links/read";
import type { EdgeKind } from "../../kernel/edges";
import { STATUS, waitSeconds } from "../serve";
import { TriggerRefusal } from "../triggers/refusal";
import { TypeRefusal } from "../types/refusal";
import { VaultRefusal } from "../vault/refusal";
import { FileRefusal } from "../files/refusal";
import { isHeldNotice, keepHeldCall, parseHeldMeta, shownToAgent } from "../agents/held";
import { readHeldCallForAgent } from "../agents/held-answer";
import { matchesHold } from "../agents/holds";
import type { AgentReads } from "../agents/reads";
import { type Seen, seenBy } from "../agents/seen";
import { fromItsPlace, isPlaceScoped, paginatePlaces, placeItemOf, placesOf, placesOnPaths, type PlaceRecord } from "../places";
import { assertNoProtectedDescendants, isBlockedTargetOnly, isForbiddenMcpType, isInBlockedSubtree, isSignInSettingsAtom, refuseCreate, refuseMove, refuseRemove, refuseUpdate, SIGN_IN_SETTINGS_URN } from "./bans";
import { FILE_TOOLS, handleFileRead, handleFileWrite, handleGrep, handleTree } from "./files";
import { QUERY_HTTP_LIMIT_DEFAULT, QUERY_HTTP_LIMIT_MAX, runQuery } from "../search/query";
import { QUERY_INPUT_MAX_CP } from "../../kernel/query-words";
import type { VecRuntime } from "../vec/runtime";
import {
  frameQueryPayload,
  frameAtomPayload,
  frameFlowsPayload,
  frameFlowValue,
  frameKeyedListPayload,
  frameListPayload,
  LIST_LIMIT_BYTES,
  mcpShown,
  READ_LIMIT_BYTES,
  toolDomainError,
  untrustedToolResult,
  type McpToolResult,
} from "./frame";

export { SIGN_IN_SETTINGS_URN, isSignInSettingsAtom } from "./bans";

/** Bounded tree traversal limits for `flow_list` to prevent DoS on large gateway trees. */
const FLOW_LIST_DEFAULT_LIMIT = 50;
const FLOW_LIST_MAX_LIMIT = 100;
const FLOW_LIST_MAX_VISITED = 2_000;
const MAX_REVISION = 999_999_999_999_999;

export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

const UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    trusted: { type: "object" },
    untrusted_data: { type: "object" },
    trust_boundary: { type: "string" },
  },
  required: ["trusted", "untrusted_data", "trust_boundary"],
};

const FLOW_RUN_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    trusted: { type: "object" },
    untrusted_data: {},
    trust_boundary: { type: "string" },
  },
  required: ["trusted", "untrusted_data", "trust_boundary"],
};

/** MC5, MC9: 100% static compile-time tool catalog (Parts 1 & 2). Zero user data is ever interpolated. */
export const ALL_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: "atom_search",
    description: "Search readable Atom records by name, text, or both. Supports unbound and place-scoped tokens/agents naming atom.get. When no atom holds every word of a query of three or more words (within directly read places), answers atoms that hold at least half of them, with partial: true.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Search query text." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum number of matches (1 to 50, default 20)." },
        in: { type: "string", enum: ["names", "text", "all"], description: "Where to search: names, text, or all (default all)." },
        first_in: { type: "string", minLength: 1, maxLength: 255, description: "List matches inside this folder first, then matches elsewhere; cannot be combined with under." },
        under: { type: "string", minLength: 1, maxLength: 255, description: "Search only inside this folder's descendants; cannot be combined with first_in." },
        type: { type: "string", minLength: 1, maxLength: NAME_LIMIT, description: "Exact atom type to match (one type string, no subtypes)." },
        updated_since: { type: "string", description: "Inclusive ISO-8601 UTC or offset timestamp lower bound on updated_at." },
      },
      required: ["q"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_get",
    description: "Read a single Atom record by ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Atom ID to read." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_list_roots",
    description: "List root Atom records visible to this token, paginated. For a token limited to places, answers those places with path [id] and place: true; file tools reach a place by / and its name, or by its id when two places share the name or it holds /.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: PAGE_LIMIT, description: "Maximum atoms per page (1 to 1000)." },
        after: { type: "string", description: "Opaque pagination cursor returned as next from a previous page." },
      },
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_list_children",
    description: "List direct children of a readable Atom, paginated.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Parent Atom ID." },
        limit: { type: "integer", minimum: 1, maximum: PAGE_LIMIT, description: "Maximum atoms per page (1 to 1000)." },
        after: { type: "string", description: "Opaque pagination cursor returned as next from a previous page." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_create",
    description:
      "Create a new Atom record under an existing non-system parent Atom. When creating an atom.file.markdown note, include YAML frontmatter with tags (prefer tags already used under that parent) and queries (varied search phrases or questions; put the most important ones first, since the first 24 are embedded for meaning and up to 256 are read by words).",
    inputSchema: {
      type: "object",
      properties: {
        parent_id: { type: "string", minLength: 1, maxLength: 255, description: "Parent Atom ID." },
        doc: { type: "object", description: "Atom document object (must include name and type)." },
        urn: { type: ["string", "null"], description: "Optional non-reserved URN." },
        config: { type: ["object", "null"], description: "Optional Atom config object or null." },
        reason: { type: "string", maxLength: 200, description: "Optional plain-text reason when an agent call may wait for approval." },
        until: { type: "string", description: "Optional ISO-8601 wait deadline (5 minutes to 7 days) when an agent call is held." },
      },
      required: ["parent_id", "doc"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "atom_update",
    description: "Update an existing non-system Atom's document, config, or URN, with optional optimistic revision check.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Atom ID to update." },
        doc: { type: "object", description: "Replacement Atom document object." },
        urn: { type: ["string", "null"], description: "Optional replacement URN or null." },
        config: { type: ["object", "null"], description: "Optional replacement config object or null." },
        revision: { type: "integer", minimum: 1, description: "Expected current revision for optimistic concurrency check." },
        reason: { type: "string", maxLength: 200, description: "Optional plain-text reason when an agent call may wait for approval." },
        until: { type: "string", description: "Optional ISO-8601 wait deadline (5 minutes to 7 days) when an agent call is held." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_move",
    description: "Move an existing non-system Atom under another parent Atom within the same governance boundary.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Atom ID to move." },
        parent_id: { type: "string", minLength: 1, maxLength: 255, description: "Destination parent Atom ID." },
        reason: { type: "string", maxLength: 200, description: "Optional plain-text reason when an agent call may wait for approval." },
        until: { type: "string", description: "Optional ISO-8601 wait deadline (5 minutes to 7 days) when an agent call is held." },
      },
      required: ["id", "parent_id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_copy",
    description: "Copy an existing non-system Atom and its subtree under another parent Atom.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Atom ID to copy." },
        parent_id: { type: "string", minLength: 1, maxLength: 255, description: "Destination parent Atom ID." },
        name: { type: "string", minLength: 1, maxLength: NAME_LIMIT, description: "Optional name for the copied root Atom." },
        reason: { type: "string", maxLength: 200, description: "Optional plain-text reason when an agent call may wait for approval." },
        until: { type: "string", description: "Optional ISO-8601 wait deadline (5 minutes to 7 days) when an agent call is held." },
      },
      required: ["id", "parent_id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "atom_delete",
    description: "Delete an existing non-system Atom and its non-protected descendants. Always moves to the Bin for 30 days (refused if the Bin cannot take it, never permanent).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Atom ID to delete." },
        reason: { type: "string", maxLength: 200, description: "Optional plain-text reason when an agent call may wait for approval." },
        until: { type: "string", description: "Optional ISO-8601 wait deadline (5 minutes to 7 days) when an agent call is held." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "flow_list",
    description: "List runnable gateway flow addresses visible and openable by this token.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", minLength: 1, maxLength: 253, description: "Optional gateway host name filter." },
        limit: { type: "integer", minimum: 1, maximum: FLOW_LIST_MAX_LIMIT, description: "Maximum flow addresses to return (1 to 100, default 50)." },
      },
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "flow_run",
    description: "Run a published gateway flow at a host and path openable by this token.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", minLength: 1, maxLength: 253, description: "Gateway host name." },
        path: { type: "string", minLength: 1, description: "Request path starting with /." },
        method: { type: "string", enum: [...METHODS], description: "HTTP method for the flow (default POST)." },
        params: { type: "object", description: "JSON object parameters (up to 64 KiB; omitted or empty for GET/DELETE)." },
        query: { type: "object", additionalProperties: { type: "string" }, description: "Optional query string key/value pairs (at most 64 strings)." },
        reason: { type: "string", maxLength: 200, description: "Optional plain-text reason when an agent call may wait for approval." },
        until: { type: "string", description: "Optional ISO-8601 wait deadline (5 minutes to 7 days) when an agent call is held." },
      },
      required: ["host", "path"],
      additionalProperties: false,
    },
    outputSchema: FLOW_RUN_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "held_call_get",
    description: "Read the state and outcome of one of this agent's held calls.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Held call ID to read." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_backlinks",
    description: "List readable atoms linking to or referencing a given Atom, newest first. Requires atom.get and excludes settings/sign-in. Bounded by a separate 10/s rate limit and closed-answer budget; more: true may reflect reaching that bound.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Target Atom ID." },
        limit: { type: "integer", minimum: 1, maximum: BACKLINKS_LIMIT_MAX, description: `Maximum backlinks to return (1 to ${BACKLINKS_LIMIT_MAX}, default ${BACKLINKS_LIMIT_DEFAULT}).` },
        kind: { type: "string", enum: ["link", "quote", "supersedes", "ref", "trigger"], description: "Optional edge kind filter." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_related",
    description: "List readable atoms related to a given Atom by 1–2 hops over visible link, quote, supersedes, ref, and shared-tag relations (GR5, GR8, GR9, GR10), including outgoing links as why: \"links to\" unless beyond is true (2-step and shared-tag only). Requires atom.get and excludes settings/sign-in. Bounded by a separate 10/s rate limit and closed-answer budget.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Target Atom ID." },
        limit: { type: "integer", minimum: 1, maximum: RELATED_LIMIT_MAX, description: `Maximum related atoms to return (1 to ${RELATED_LIMIT_MAX}, default ${RELATED_LIMIT_DEFAULT}).` },
        beyond: { type: "boolean", description: "When true, omit 1-step neighbours and return only 2-step related atoms." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "query",
    description:
      "Query notes and documents in your own words (a question, symptom, phrase, error, or keywords) and get the passages that match, each with its place. Start here when you want to find something by meaning or topic; use atom_search when you know the name or exact words. Every passage says how closely it matches the query (high, middling, low), not whether it is true. If nothing_sure is true, say that nothing certain was found instead of guessing. Read the whole note with atom_get when a passage is not enough.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: QUERY_INPUT_MAX_CP, description: `Query to answer (1 to ${QUERY_INPUT_MAX_CP} characters).` },
        limit: { type: "integer", minimum: 1, maximum: QUERY_HTTP_LIMIT_MAX, description: `Maximum passages to return (1 to ${QUERY_HTTP_LIMIT_MAX}, default ${QUERY_HTTP_LIMIT_DEFAULT}).` },
        under: { type: "string", minLength: 1, maxLength: 255, description: "Optional folder Atom ID to limit the search under." },
        type: { type: "string", minLength: 1, maxLength: 255, description: "Optional exact Atom type filter." },
        updated_since: { type: "string", minLength: 1, maxLength: 64, description: "Optional ISO-8601 timestamp with timezone filter." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ...FILE_TOOLS,
]);

export const READ_TOOLS: readonly McpToolDefinition[] = Object.freeze(ALL_TOOLS.slice(0, 4));

/** MC5, AG9: filters static tool definitions to those compatible with the token's declared permissions (respecting P18) and agent identity. */
export function toolsForScope(scope: Scope, isAgent = false): readonly McpToolDefinition[] {
  const hasGet = scope.permissions.includes("atom.get") || scope.permissions.includes("system.get");
  const hasList = scope.permissions.includes("atom.list") || scope.permissions.includes("system.list");
  const hasCreate = scope.permissions.includes("atom.create") || scope.permissions.includes("system.create");
  const hasEdit = scope.permissions.includes("atom.edit") || scope.permissions.includes("system.edit");
  const hasDelete = scope.permissions.includes("atom.delete") || scope.permissions.includes("system.delete");
  const hasOpen = scope.permissions.includes(OPEN);
  return ALL_TOOLS.filter(tool => {
    switch (tool.name) {
      case "atom_search":
      case "atom_backlinks":
      case "atom_related":
      case "query":
        return scope.app === undefined && scope.permissions.includes("atom.get");
      case "atom_get":
        return hasGet;
      case "atom_list_roots":
        return hasList || (scope.atoms !== null && hasGet);
      case "atom_list_children":
        return hasGet && hasList;
      case "atom_create":
        return hasCreate;
      case "atom_update":
        return hasEdit;
      case "atom_move":
        return hasDelete && hasCreate;
      case "atom_copy":
        return hasGet && hasCreate;
      case "atom_delete":
        return hasDelete;
      case "flow_list":
        return hasGet && hasOpen;
      case "flow_run":
        return hasOpen;
      case "held_call_get":
        return isAgent;
      case "file_read":
        return scope.permissions.includes("atom.get");
      case "file_write":
        return (
          scope.permissions.includes("atom.get") &&
          (scope.permissions.includes("atom.create") || scope.permissions.includes("atom.edit"))
        );
      case "tree":
      case "grep":
        return scope.permissions.includes("atom.get") && scope.permissions.includes("atom.list");
      default:
        return false;
    }
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new JsonRpcError(-32602, `Unknown argument: ${key}`);
    }
  }
}

function validAtomId(v: unknown): v is Id {
  if (typeof v !== "string" || v.length === 0) return false;
  if (Buffer.byteLength(v, "utf8") > NAME_LIMIT) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = v.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function parsePageArgs(args: Record<string, unknown>): PageRequest {
  const page: PageRequest = {};
  if (args.limit !== undefined) {
    if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > PAGE_LIMIT) {
      throw new JsonRpcError(-32602, `limit must be an integer between 1 and ${PAGE_LIMIT}`);
    }
    page.limit = args.limit;
  }
  if (args.after !== undefined) {
    if (typeof args.after !== "string") {
      throw new JsonRpcError(-32602, "after must be a string");
    }
    page.after = args.after;
  }
  return page;
}

/** W14 + W3 + MC8: resolves an atom readable over MCP (refusing secret folders and `settings/sign-in` as null). */
export async function readableForMcp(kernel: KernelReader, asker: Asker, id: Id): Promise<Atom | null> {
  const found = await readable(kernel, asker, await kernel.get(id));
  if (found === null) return null;
  if (await isSignInSettingsAtom(kernel, found)) return null;
  return found;
}

/** Resolves the readable maximal places for a place-scoped MCP caller, enforcing `settings/sign-in` (MC8). */
export async function mcpPlacesOf(tx: KernelReader, asker: Asker): Promise<PlaceRecord[]> {
  const signInId = (await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
  return await placesOf(tx, asker, atom => signInId !== null && (atom.id === signInId || atom.path.includes(signInId)));
}

/** Resolves only the readable `scope.atoms` entries along `paths` for MCP, enforcing `settings/sign-in` (MC8). */
export async function mcpPlacesOnPaths(
  tx: KernelReader,
  asker: Asker,
  paths: readonly (readonly Id[])[],
): Promise<ReadonlySet<Id>> {
  const signInId = (await tx.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
  return await placesOnPaths(tx, asker, paths, atom => signInId !== null && (atom.id === signInId || atom.path.includes(signInId)));
}

/** AG12 + place clipping: clips ancestor IDs above the caller's places when `scope.atoms !== null`. */
export async function seenForMcp(
  tx: KernelReader,
  asker: Asker,
  atom: Atom,
  placeIds?: ReadonlySet<Id> | null,
): Promise<Seen> {
  const seen = await seenBy(tx, asker, atom);
  if (!isPlaceScoped(asker)) return seen;
  const ids = placeIds === undefined ? await mcpPlacesOnPaths(tx, asker, [atom.path]) : placeIds;
  return ids === null ? seen : fromItsPlace(seen, ids, asker.scope?.exact === true);
}

/**
 * Shared W7 + A33 + W14 + MC8 page shaping for `atom_list_roots`, `atom_list_children`, and `resources/list`.
 * Never leaks secret-folder contents or `settings/sign-in`, and trims `atom.list`-only items to `{ id, name, type }`.
 */
export async function shapeListedPage(
  page: PageAs,
  kernel: KernelReader,
  asker: Asker,
  top: Id | null,
): Promise<{ atoms: Array<Atom | Seen | { id: Id; name: string; type: string }>; next: string | null }> {
  const hidden = await out(kernel);
  const admin: { known?: boolean } = {};
  const signInId = (await kernel.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
  const placeIds = isPlaceScoped(asker) ? await mcpPlacesOnPaths(kernel, asker, page.atoms.map(a => a.path)) : null;
  const scope = asker.scope;
  const lists = new Map<Id, boolean>();
  const bound = new Map<Id, boolean>();
  const listable = async (atom: Atom): Promise<boolean> => {
    if (scope === undefined || atom.id === top) return true;
    const known = lists.get(atom.id);
    if (known !== undefined) return known;
    const parent = atom.parent_id === null || atom.parent_id === top ? null : await kernel.get(atom.parent_id);
    const yes = (await within(kernel, scope, "atom.list", atom, bound)) && (parent === null || (await listable(parent)));
    lists.set(atom.id, yes);
    return yes;
  };
  const atoms: Array<Atom | Seen | { id: Id; name: string; type: string }> = [];
  for (let i = 0; i < page.atoms.length; i++) {
    const atom = page.atoms[i]!;
    if ((await hidden.ofLists(atom)) || !(await listable(atom))) continue;
    if (signInId !== null && (atom.id === signInId || atom.path.includes(signInId))) continue;
    const whole = page.held![i] && (scope === undefined || (await within(kernel, scope, "atom.get", atom, bound)));
    // AG12: the agent in `*_via`, as the one who asks may know it.
    if (whole) {
      const seen = await seenBy(kernel, asker, atom, admin);
      atoms.push(placeIds === null ? seen : fromItsPlace(seen, placeIds, scope?.exact === true));
    } else {
      atoms.push({ id: atom.id, name: atom.name, type: atom.type });
    }
  }
  return { atoms, next: page.next };
}

function mapDomainError(error: unknown): McpToolResult {
  if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
    if (error.code === "permission.denied" && error.about !== undefined) {
      return toolDomainError("permission.denied", { permission: error.about });
    }
    if (error.code === "input.invalid" && error.about === "ambiguous root path; address by id") {
      return toolDomainError("input.invalid", { hint: "ambiguous root path; address by id" });
    }
    if (STATUS[error.code] === 429) {
      return toolDomainError(error.code, { wait: waitSeconds(error.about) });
    }
    if (
      error instanceof TypeRefusal ||
      error instanceof AddressRefusal ||
      error instanceof TriggerRefusal ||
      error instanceof AppRefusal ||
      error instanceof VaultRefusal ||
      error instanceof FileRefusal
    ) {
      return toolDomainError(error.code, error.said);
    }
    return toolDomainError(error.code);
  }
  throw error;
}

export interface McpToolContext {
  kernel: Kernel;
  searchRate: SearchRate;
  linksRate?: SearchRate;
  gateway: Gateway;
  flows?: Flows;
  runs?: Runs;
  flowSeconds: number;
  now?: () => number;
  agentReads?: AgentReads;
  agentTrailLimits?: AgentTrailLimits;
  copyGuard?: CopyGuard;
  listGate?: ListingGate;
  binLimits?: BinLimits;
  vec?: VecRuntime | null;
}

const FALLBACK_COPY_GUARD = openCopyGuard();
const FALLBACK_LIST_GATE = new ListingGate();

async function listRunnableFlows(
  kernel: KernelReader,
  names: Names,
  asker: Asker & { how: "token"; scope: Scope },
  hostFilter: string | undefined,
  limit: number,
): Promise<Array<Record<string, unknown>>> {
  const gateway = await gatewayOf(kernel);
  if (gateway === null) return [];

  const found: Array<Record<string, unknown>> = [];
  let visited = 0;

  const walkNode = async (hostName: string, node: Atom, segments: readonly string[], depth: number): Promise<void> => {
    if (found.length >= limit || visited >= FLOW_LIST_MAX_VISITED) return;
    visited++;

    if ((await readable(kernel, asker, node)) !== null && (await may(kernel, asker, OPEN, node.id))) {
      const serves = servesOf(node.doc);
      if (serves !== null && serves.kind === "flow") {
        const ran = await ranBy(kernel, node, serves);
        if (!("nothing" in ran)) {
          const path = segments.length === 0 ? "/" : `/${segments.join("/")}`;
          // GW14, F13, G11: disclose the resolved registry version ONLY when caller also holds `atom.get` on the entry.
          const getsEntry = await may(kernel, asker, "atom.get", ran.entry);
          found.push({
            host: hostName,
            path,
            methods: [...serves.methods],
            flow: serves.flow,
            of: `${serves.scope}/${serves.name}`,
            ...(getsEntry ? { version: ran.version } : {}),
          });
          if (found.length >= limit) return;
        }
      }
    }

    if (depth >= PARTS_DEEP) return;
    let after: string | undefined;
    do {
      const page = await kernel.children(node.id, { limit: PAGE_LIMIT, after });
      for (const child of page.atoms) {
        if (found.length >= limit || visited >= FLOW_LIST_MAX_VISITED) return;
        if ((await kindOf(kernel, child.type)) === "address") {
          await walkNode(hostName, child, [...segments, child.name], depth + 1);
        } else {
          visited++;
        }
      }
      after = page.next ?? undefined;
    } while (after !== undefined && found.length < limit && visited < FLOW_LIST_MAX_VISITED);
  };

  // Direct lookup when filtering by a single host (no full gateway scan).
  if (hostFilter !== undefined) {
    if (!isHostName(hostFilter) || !names.lets(hostFilter)) return [];
    const host = await hostNamed(kernel, hostFilter);
    if (host !== null) await walkNode(host.name, host, [], 0);
    return found;
  }

  let after: string | undefined;
  do {
    const page = await kernel.children(gateway.id, { limit: PAGE_LIMIT, after });
    for (const host of page.atoms) {
      if (found.length >= limit || visited >= FLOW_LIST_MAX_VISITED) break;
      if ((await kindOf(kernel, host.type)) !== "host" || !names.lets(host.name)) {
        visited++;
        continue;
      }
      await walkNode(host.name, host, [], 0);
    }
    after = page.next ?? undefined;
  } while (after !== undefined && found.length < limit && visited < FLOW_LIST_MAX_VISITED);

  return found;
}

/** Validates `flow_run` `query` object against F7 limits (<= 64 strings, 1..256 B keys, <= 1024 B values). */
function parseFlowQuery(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new AtomError("input.invalid", "query must be an object of strings");
  }
  const entries = Object.entries(raw);
  if (entries.length > NAMES_AT_MOST) {
    throw new AtomError("input.invalid", `query accepts at most ${NAMES_AT_MOST} keys`);
  }
  const pairs: [string, string][] = [];
  for (const [k, v] of entries) {
    if (typeof v !== "string") {
      throw new AtomError("input.invalid", "query values must be strings");
    }
    if (k === "" || Buffer.byteLength(k, "utf8") > NAME_BYTES || Buffer.byteLength(v, "utf8") > VALUE_BYTES) {
      throw new AtomError("input.invalid", "query key or value exceeds F7 bounds");
    }
    pairs.push([k, v]);
  }
  return Object.fromEntries(pairs);
}

/** Validates `flow_run` `params` object against F7 limits (<= 64 KiB JSON object; omitted/empty for GET/DELETE). */
function parseFlowParams(raw: unknown, method: Method): JsonObject {
  const withBody = method === "POST" || method === "PUT" || method === "PATCH";
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new AtomError("input.invalid", "params must be a JSON object");
  }
  if (!withBody) {
    if (Object.keys(raw).length > 0) {
      throw new AtomError("input.invalid", `${method} flows do not accept params`);
    }
    return {};
  }
  const encoded = Buffer.byteLength(JSON.stringify(raw), "utf8");
  if (encoded > BODY_BYTES) {
    throw new AtomError("request.too_large", "params exceeds 64 KiB");
  }
  return raw as JsonObject;
}

/** MC5, MC8, MC9: dispatches any MCP Part 1 or Part 2 tool call. */
export async function callTool(
  ctx: McpToolContext,
  asker: Asker & { how: "token"; scope: Scope },
  name: string,
  rawArgs: unknown,
  hold: (seconds: number) => void = () => {},
  signal?: AbortSignal,
): Promise<McpToolResult> {
  const { kernel, searchRate, gateway } = ctx;
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    throw new JsonRpcError(-32602, "arguments must be an object");
  }

  try {
    if (name === "atom_search") {
      assertOnlyKeys(args, ["q", "limit", "in", "first_in", "under", "type", "updated_since"]);
      if (typeof args.q !== "string") {
        throw new JsonRpcError(-32602, "q must be a string");
      }
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) {
        throw new JsonRpcError(-32602, "limit must be an integer between 1 and 50");
      }
      if (args.in !== undefined && args.in !== "names" && args.in !== "text" && args.in !== "all") {
        throw new JsonRpcError(-32602, "in must be names, text, or all");
      }
      if (args.first_in !== undefined && (!validAtomId(args.first_in) || /[\u0000-\u001f\u007f]/.test(args.first_in))) {
        throw new JsonRpcError(-32602, "first_in must be a non-empty valid atom ID");
      }
      if (args.under !== undefined && (!validAtomId(args.under) || /[\u0000-\u001f\u007f]/.test(args.under))) {
        throw new JsonRpcError(-32602, "under must be a non-empty valid atom ID");
      }
      if (args.first_in !== undefined && args.under !== undefined) {
        throw new JsonRpcError(-32602, "under cannot be combined with first_in");
      }
      if (
        args.type !== undefined &&
        (typeof args.type !== "string" ||
          args.type.length === 0 ||
          !args.type.isWellFormed() ||
          Buffer.byteLength(args.type, "utf8") > NAME_LIMIT ||
          /[\u0000-\u001f\u007f]/.test(args.type))
      ) {
        throw new JsonRpcError(-32602, `type must be a non-empty valid string up to ${NAME_LIMIT} UTF-8 bytes`);
      }
      let updatedSince: string | undefined;
      if (args.updated_since !== undefined) {
        if (typeof args.updated_since !== "string") {
          throw new JsonRpcError(-32602, "updated_since must be a valid ISO-8601 timestamp with timezone");
        }
        const parsed = parseStrictIsoTimestamp(args.updated_since);
        if (parsed === null) {
          throw new JsonRpcError(-32602, "updated_since must be a valid ISO-8601 timestamp with timezone");
        }
        updatedSince = parsed;
      }
      const withinMode = (args.in as SearchIn | undefined) ?? "all";
      const limit = args.limit as number | undefined;
      const firstIn = args.first_in as Id | undefined;
      const under = args.under as Id | undefined;
      const filterType = args.type as string | undefined;

      // SC8, SR14, A33, MC5: search works for unbound and place-scoped tokens/agents naming `atom.get` (never app frame tokens, SH10/SH18).
      if (asker.scope.app !== undefined || !asker.scope.permissions.includes("atom.get")) {
        return toolDomainError("permission.denied", { permission: "atom.get" });
      }
      // SR11: shared 10/s per-principal search limit across REST and MCP (each agent counted apart from its owner).
      searchRate.take(searchPrincipalOf(asker));
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);

      const found = await listGate.run(gateTarget.key, signal, () =>
        kernel.reading(tx =>
          runSearch(tx, asker, {
            q: args.q as string,
            limit,
            in: withinMode,
            first_in: firstIn,
            under,
            type: filterType,
            updated_since: updatedSince,
            // SC10, SR12, W14, MC8: unconditional `settings/sign-in` ban for all `/mcp` callers.
            excludeSignIn: true,
          }),
        ),
        { subKey: gateTarget.subKey, subWaitMax: gateTarget.subWaitMax },
      );

      ctx.agentReads?.record(asker);
      if ("inside" in found) {
        const untrusted = frameListPayload(
          found.atoms,
          {
            inside: found.inside,
            inside_more: found.inside_more,
            more: found.more,
            ...(found.partial ? { partial: true as const } : {}),
          },
          LIST_LIMIT_BYTES,
        );
        return untrustedToolResult(
          {
            tool: "atom_search",
            count: untrusted.atoms.length,
            inside: untrusted.inside ?? 0,
            inside_more: untrusted.inside_more ?? false,
            more: untrusted.more ?? false,
            ...(found.partial ? { partial: true as const } : {}),
          },
          untrusted,
        );
      }
      const untrusted = frameListPayload(
        found.atoms,
        { more: found.more, ...(found.partial ? { partial: true as const } : {}) },
        LIST_LIMIT_BYTES,
      );
      return untrustedToolResult(
        {
          tool: "atom_search",
          count: untrusted.atoms.length,
          more: untrusted.more ?? false,
          ...(found.partial ? { partial: true as const } : {}),
        },
        untrusted,
      );
    }

    if (name === "atom_backlinks") {
      assertOnlyKeys(args, ["id", "limit", "kind"]);
      if (!validAtomId(args.id) || /[\u0000-\u001f\u007f]/.test(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > BACKLINKS_LIMIT_MAX)) {
        throw new JsonRpcError(-32602, `limit must be an integer between 1 and ${BACKLINKS_LIMIT_MAX}`);
      }
      if (
        args.kind !== undefined &&
        args.kind !== "link" &&
        args.kind !== "quote" &&
        args.kind !== "supersedes" &&
        args.kind !== "ref" &&
        args.kind !== "trigger"
      ) {
        throw new JsonRpcError(-32602, "kind must be link, quote, supersedes, ref, or trigger");
      }
      if (asker.scope.app !== undefined || !asker.scope.permissions.includes("atom.get")) {
        return toolDomainError("permission.denied", { permission: "atom.get" });
      }
      (ctx.linksRate ?? new SearchRate(ctx.now)).take(searchPrincipalOf(asker));
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);
      const found = await listGate.run(
        gateTarget.key,
        signal,
        () =>
          kernel.reading(tx =>
            readBacklinks(tx, asker, args.id as Id, {
              excludeSignIn: true,
              limit: (args.limit as number | undefined) ?? BACKLINKS_LIMIT_DEFAULT,
              kind: args.kind as EdgeKind | undefined,
            }),
          ),
        { subKey: gateTarget.subKey, subWaitMax: gateTarget.subWaitMax },
      );
      ctx.agentReads?.record(asker);
      const untrusted = frameKeyedListPayload(
        "backlinks",
        found.backlinks as unknown as Record<string, unknown>[],
        { more: found.more, ...(found.catching_up ? { catching_up: true as const } : {}) },
        LIST_LIMIT_BYTES,
      );
      return untrustedToolResult(
        {
          tool: "atom_backlinks",
          count: (untrusted.backlinks as unknown[]).length,
          more: untrusted.more === true,
          ...(found.catching_up ? { catching_up: true as const } : {}),
        },
        untrusted,
      );
    }

    if (name === "atom_related") {
      assertOnlyKeys(args, ["id", "limit", "beyond"]);
      if (!validAtomId(args.id) || /[\u0000-\u001f\u007f]/.test(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > RELATED_LIMIT_MAX)) {
        throw new JsonRpcError(-32602, `limit must be an integer between 1 and ${RELATED_LIMIT_MAX}`);
      }
      if (args.beyond !== undefined && typeof args.beyond !== "boolean") {
        throw new JsonRpcError(-32602, "beyond must be a boolean");
      }
      if (asker.scope.app !== undefined || !asker.scope.permissions.includes("atom.get")) {
        return toolDomainError("permission.denied", { permission: "atom.get" });
      }
      (ctx.linksRate ?? new SearchRate(ctx.now)).take(searchPrincipalOf(asker));
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);
      const found = await listGate.run(
        gateTarget.key,
        signal,
        () =>
          kernel.reading(tx =>
            readRelated(tx, asker, args.id as Id, {
              excludeSignIn: true,
              limit: (args.limit as number | undefined) ?? RELATED_LIMIT_DEFAULT,
              beyond: args.beyond === true,
            }),
          ),
        { subKey: gateTarget.subKey, subWaitMax: gateTarget.subWaitMax },
      );
      ctx.agentReads?.record(asker);
      const untrusted = frameKeyedListPayload(
        "related",
        found.related as unknown as Record<string, unknown>[],
        { more: found.more, ...(found.catching_up ? { catching_up: true as const } : {}) },
        LIST_LIMIT_BYTES,
      );
      return untrustedToolResult(
        {
          tool: "atom_related",
          count: (untrusted.related as unknown[]).length,
          more: untrusted.more === true,
          ...(found.catching_up ? { catching_up: true as const } : {}),
        },
        untrusted,
      );
    }

    if (name === "query") {
      assertOnlyKeys(args, ["query", "limit", "under", "type", "updated_since"]);
      if (typeof args.query !== "string") {
        throw new JsonRpcError(-32602, "query must be a string");
      }
      const trimmed = args.query.trim();
      const cpLen = [...trimmed].length;
      if (cpLen === 0 || cpLen > QUERY_INPUT_MAX_CP) {
        throw new JsonRpcError(-32602, `query must be 1 to ${QUERY_INPUT_MAX_CP} characters`);
      }
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > QUERY_HTTP_LIMIT_MAX)) {
        throw new JsonRpcError(-32602, `limit must be an integer between 1 and ${QUERY_HTTP_LIMIT_MAX}`);
      }
      if (args.under !== undefined && (!validAtomId(args.under) || /[\u0000-\u001f\u007f]/.test(args.under))) {
        throw new JsonRpcError(-32602, "under must be a non-empty valid atom ID");
      }
      if (
        args.type !== undefined &&
        (typeof args.type !== "string" ||
          args.type.length === 0 ||
          !args.type.isWellFormed() ||
          Buffer.byteLength(args.type, "utf8") > NAME_LIMIT ||
          /[\u0000-\u001f\u007f]/.test(args.type))
      ) {
        throw new JsonRpcError(-32602, `type must be a non-empty valid string up to ${NAME_LIMIT} UTF-8 bytes`);
      }
      let updatedSince: string | undefined;
      if (args.updated_since !== undefined) {
        if (typeof args.updated_since !== "string") {
          throw new JsonRpcError(-32602, "updated_since must be a valid ISO-8601 timestamp with timezone");
        }
        const parsed = parseStrictIsoTimestamp(args.updated_since);
        if (parsed === null) {
          throw new JsonRpcError(-32602, "updated_since must be a valid ISO-8601 timestamp with timezone");
        }
        updatedSince = parsed;
      }
      if (asker.scope.app !== undefined || !asker.scope.permissions.includes("atom.get")) {
        return toolDomainError("permission.denied", { permission: "atom.get" });
      }
      searchRate.take(searchPrincipalOf(asker));
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);
      const found = await listGate.run(
        gateTarget.key,
        signal,
        () =>
          runQuery(kernel, ctx.vec, asker, {
            query: trimmed,
            limit: (args.limit as number | undefined) ?? QUERY_HTTP_LIMIT_DEFAULT,
            under: args.under as Id | undefined,
            type: args.type as string | undefined,
            updated_since: updatedSince,
            excludeSignIn: true,
            signal,
          }),
        { subKey: gateTarget.subKey, subWaitMax: gateTarget.subWaitMax },
      );
      ctx.agentReads?.record(asker);
      const untrusted = frameQueryPayload(found, LIST_LIMIT_BYTES);
      const result = untrustedToolResult(
        {
          tool: "query",
          count: untrusted.passages.length,
          meaning: untrusted.meaning,
          calibrated: untrusted.calibrated,
          more: untrusted.more,
          nothing_sure: untrusted.nothing_sure,
          ...(untrusted.nothing_sure ? { summary: "Nothing sure was found." } : {}),
        },
        untrusted,
      );
      if (untrusted.nothing_sure && result.content[0]) {
        result.content[0] = {
          ...result.content[0],
          text: `Nothing sure was found.\n${result.content[0].text}`,
        };
      }
      return result;
    }

    if (name === "atom_get") {
      assertOnlyKeys(args, ["id"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      // AG12: the agent in `*_via`, as the one who asks may know it.
      const atom = await kernel.reading(async tx => {
        const found = await readableForMcp(tx, asker, args.id as Id);
        return found === null ? null : await seenForMcp(tx, asker, found);
      });
      if (atom === null) return toolDomainError("atom.not_found");
      ctx.agentReads?.record(asker);
      const untrusted = frameAtomPayload(atom, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_get", id: atom.id, revision: atom.revision, type: atom.type },
        untrusted,
      );
    }

    if (name === "atom_list_roots") {
      assertOnlyKeys(args, ["limit", "after"]);
      const pageReq = parsePageArgs(args);
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);
      if (isPlaceScoped(asker)) {
        const listed = await listGate.run(gateTarget.key, signal, () =>
          kernel.reading(async tx => {
            const places = await mcpPlacesOf(tx, asker);
            return paginatePlaces(places, pageReq);
          }),
          { subKey: gateTarget.subKey, subWaitMax: gateTarget.subWaitMax },
        );
        ctx.agentReads?.record(asker);
        const untrusted = frameListPayload(listed.places.map(placeItemOf), { next: listed.next }, LIST_LIMIT_BYTES);
        return untrustedToolResult(
          { tool: "atom_list_roots", count: untrusted.atoms.length, has_next: listed.next !== null },
          untrusted,
        );
      }
      const listed = await listGate.run(gateTarget.key, signal, () =>
        kernel.reading(async tx =>
          await shapeListedPage(await tx.childrenAs(asker.user, "atom.list", null, pageReq, "atom.get"), tx, asker, null),
        ),
        { subKey: gateTarget.subKey, subWaitMax: gateTarget.subWaitMax },
      );
      ctx.agentReads?.record(asker);
      const untrusted = frameListPayload(listed.atoms, { next: listed.next }, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_list_roots", count: untrusted.atoms.length, has_next: listed.next !== null },
        untrusted,
      );
    }

    if (name === "atom_list_children") {
      assertOnlyKeys(args, ["id", "limit", "after"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      const pageReq = parsePageArgs(args);
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);
      const result = await listGate.run(gateTarget.key, signal, () =>
        kernel.reading(async tx => {
          // W14 + W3 + MC8 before permission.denied (zero existence oracle).
          if ((await readableForMcp(tx, asker, args.id as Id)) === null) {
            return { error: "atom.not_found" as const };
          }
          if (!(await may(tx, asker, "atom.list", args.id as Id))) {
            return { error: "permission.denied" as const, permission: "atom.list" };
          }
          return {
            listed: await shapeListedPage(
              await tx.childrenAs(asker.user, "atom.list", args.id as Id, pageReq, "atom.get"),
              tx,
              asker,
              args.id as Id,
            ),
          };
        }),
        { subKey: gateTarget.subKey, subWaitMax: gateTarget.subWaitMax },
      );
      if ("error" in result) {
        return result.error === "permission.denied"
          ? toolDomainError("permission.denied", { permission: result.permission })
          : toolDomainError("atom.not_found");
      }
      ctx.agentReads?.record(asker);
      const untrusted = frameListPayload(result.listed.atoms, { next: result.listed.next }, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_list_children", parent_id: args.id, count: untrusted.atoms.length, has_next: result.listed.next !== null },
        untrusted,
      );
    }

    // ---- Part 2: Write tools (MC5, MC8, MC9, AG7–AG9) ----

    const nowFn = ctx.now ?? (() => Date.now());
    const holdCtxOf = (): HoldContext | undefined => {
      if (asker.agent === undefined) return undefined;
      const at = nowFn();
      return { door: "mcp", meta: parseHeldMeta(args as JsonObject, undefined, at), now: at };
    };

    if (name === "atom_create") {
      assertOnlyKeys(args, ["parent_id", "doc", "urn", "config", "reason", "until"]);
      if (args.parent_id === null) {
        return toolDomainError("permission.denied", { permission: "system.create" });
      }
      if (!validAtomId(args.parent_id)) {
        throw new JsonRpcError(-32602, "parent_id must be a non-empty valid atom ID");
      }
      if (!isPlainObject(args.doc)) {
        throw new JsonRpcError(-32602, "doc must be an object");
      }
      if (args.urn !== undefined && args.urn !== null && typeof args.urn !== "string") {
        throw new JsonRpcError(-32602, "urn must be a string or null");
      }
      if (args.config !== undefined && args.config !== null && !isPlainObject(args.config)) {
        throw new JsonRpcError(-32602, "config must be an object or null");
      }

      const parentId = args.parent_id as Id;
      const doc = args.doc as JsonObject;
      const body: JsonObject = {
        parent_id: parentId,
        doc,
        ...(args.urn !== undefined ? { urn: args.urn as string | null } : {}),
        ...(args.config !== undefined ? { config: args.config as JsonObject | null } : {}),
      };
      const held = holdCtxOf();

      const res = await writingAs(kernel, asker, async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST (zero existence oracle).
        const parent = await readableForMcp(tx, asker, parentId);
        if (parent === null) throw new AtomError("atom.not_found");
        await refuseCreate(tx, parent, doc);
        const created = await createAtom(tx, asker, gateway, body, held, { now: held?.now ?? nowFn(), limits: ctx.agentTrailLimits });
        return isHeldNotice(created) ? created : await seenForMcp(tx, asker, created);
      });

      if (isHeldNotice(res)) {
        return untrustedToolResult({ tool: "atom_create", status: "waiting", held_call: res.held_call }, {});
      }
      const untrusted = frameAtomPayload(res, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_create", id: res.id, revision: res.revision, type: res.type },
        untrusted,
      );
    }

    if (name === "atom_update") {
      assertOnlyKeys(args, ["id", "doc", "urn", "config", "revision", "reason", "until"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      if (args.doc !== undefined && !isPlainObject(args.doc)) {
        throw new JsonRpcError(-32602, "doc must be an object");
      }
      if (args.urn !== undefined && args.urn !== null && typeof args.urn !== "string") {
        throw new JsonRpcError(-32602, "urn must be a string or null");
      }
      if (args.config !== undefined && args.config !== null && !isPlainObject(args.config)) {
        throw new JsonRpcError(-32602, "config must be an object or null");
      }
      // MC5: `revision` must be a positive integer (`input.invalid` domain error otherwise).
      let expecting: number | undefined;
      if (args.revision !== undefined) {
        if (
          typeof args.revision !== "number" ||
          !Number.isInteger(args.revision) ||
          args.revision < 1 ||
          args.revision > MAX_REVISION
        ) {
          return toolDomainError("input.invalid");
        }
        expecting = args.revision;
      }

      const id = args.id as Id;
      const doc = args.doc as JsonObject | undefined;
      const body: JsonObject = {
        ...(doc !== undefined ? { doc } : {}),
        ...(args.urn !== undefined ? { urn: args.urn as string | null } : {}),
        ...(args.config !== undefined ? { config: args.config as JsonObject | null } : {}),
      };
      const held = holdCtxOf();

      const res = await writingAs(kernel, asker, async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST (zero existence oracle).
        const target = await readableForMcp(tx, asker, id);
        if (target === null) throw new AtomError("atom.not_found");
        await refuseUpdate(tx, target, doc);
        const updated = await updateAtom(tx, asker, gateway, id, body, expecting, held, { now: held?.now ?? nowFn(), limits: ctx.agentTrailLimits });
        return isHeldNotice(updated) ? updated : await seenForMcp(tx, asker, updated);
      });

      if (isHeldNotice(res)) {
        return untrustedToolResult({ tool: "atom_update", status: "waiting", held_call: res.held_call }, {});
      }
      const untrusted = frameAtomPayload(res, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_update", id: res.id, revision: res.revision, type: res.type },
        untrusted,
      );
    }

    if (name === "atom_move") {
      assertOnlyKeys(args, ["id", "parent_id", "reason", "until"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      if (args.parent_id !== null && !validAtomId(args.parent_id)) {
        throw new JsonRpcError(-32602, "parent_id must be a non-empty valid atom ID");
      }

      const id = args.id as Id;
      const parentId = args.parent_id as Id | null;
      const held = holdCtxOf();

      const res = await writingAs(kernel, asker, async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST on both `id` and `parent_id`.
        const target = await readableForMcp(tx, asker, id);
        if (target === null) throw new AtomError("atom.not_found");
        if (parentId === null) throw new AtomError("permission.denied", "system.create");
        const dest = await readableForMcp(tx, asker, parentId);
        if (dest === null) throw new AtomError("atom.not_found");

        await refuseMove(tx, target, dest);
        // Check move permissions BEFORE scanning descendants (no read-only scan DoS or size oracle).
        await mayDo(tx, asker, "atom.delete", target);
        await mayDo(tx, asker, "atom.create", dest);
        // MC8: refuse relocating any folder containing protected descendants.
        await assertNoProtectedDescendants(tx, target);
        const moved = await moveAtom(tx, asker, gateway, id, { parent_id: parentId }, held, { now: held?.now ?? nowFn(), limits: ctx.agentTrailLimits });
        return isHeldNotice(moved) ? moved : await seenForMcp(tx, asker, moved);
      });

      if (isHeldNotice(res)) {
        return untrustedToolResult({ tool: "atom_move", status: "waiting", held_call: res.held_call }, {});
      }
      const untrusted = frameAtomPayload(res, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_move", id: res.id, parent_id: res.parent_id, revision: res.revision, type: res.type },
        untrusted,
      );
    }

    if (name === "atom_copy") {
      assertOnlyKeys(args, ["id", "parent_id", "name", "reason", "until"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      if (args.parent_id !== null && !validAtomId(args.parent_id)) {
        throw new JsonRpcError(-32602, "parent_id must be a non-empty valid atom ID");
      }
      if (args.name !== undefined && typeof args.name !== "string") {
        throw new JsonRpcError(-32602, "name must be a string");
      }

      const id = args.id as Id;
      const parentId = args.parent_id as Id | null;
      const requestedName = args.name as string | undefined;
      const held = holdCtxOf();

      const res = await withCopyGuard(ctx.copyGuard ?? FALLBACK_COPY_GUARD, asker.user, async () =>
        await writingAs(kernel, asker, async tx => {
          // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST on both `id` and `parent_id`.
          const source = await readableForMcp(tx, asker, id);
          if (source === null) throw new AtomError("atom.not_found");
          if (parentId === null) throw new AtomError("permission.denied", "system.create");
          const dest = await readableForMcp(tx, asker, parentId);
          if (dest === null) throw new AtomError("atom.not_found");

          await refuseCreate(tx, dest, { ...source.doc, name: requestedName ?? source.name });
          if (
            (await isInBlockedSubtree(tx, source)) ||
            (await isBlockedTargetOnly(tx, source)) ||
            (await isForbiddenMcpType(tx, source.type))
          ) {
            throw new AtomError("permission.denied", "atom.create");
          }

          const body: JsonObject = {
            parent_id: parentId,
            ...(requestedName !== undefined ? { name: requestedName } : {}),
          };
          const copied = await copyAtom(tx, asker, gateway, id, body, held, { now: held?.now ?? nowFn(), limits: ctx.agentTrailLimits }, { mcp: true });
          return isHeldNotice(copied) ? copied : await seenForMcp(tx, asker, copied);
        }),
      );

      if (isHeldNotice(res)) {
        return untrustedToolResult({ tool: "atom_copy", status: "waiting", held_call: res.held_call }, {});
      }
      const untrusted = frameAtomPayload(res, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_copy", id: res.id, parent_id: res.parent_id, revision: res.revision, type: res.type },
        untrusted,
      );
    }

    if (name === "atom_delete") {
      assertOnlyKeys(args, ["id", "reason", "until"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }

      const id = args.id as Id;
      const held = holdCtxOf();
      const removed = await writingAs(kernel, asker, async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST (zero existence oracle).
        const target = await readableForMcp(tx, asker, id);
        if (target === null) throw new AtomError("atom.not_found");
        await refuseRemove(tx, target);
        // Check `atom.delete` on target BEFORE scanning descendants (no read-only scan DoS or size oracle).
        await mayDo(tx, asker, "atom.delete", target);
        await assertNoProtectedDescendants(tx, target);
        return await removeAtom(tx, asker, id, held, { now: held?.now ?? nowFn(), limits: ctx.agentTrailLimits }, {
          // #297 (Draft 6): behind MCP there is always an agent — Bin is ALWAYS required for every MCP caller.
          binMode: "required",
          binLimits: ctx.binLimits,
        });
      });

      if (isHeldNotice(removed)) {
        return untrustedToolResult({ tool: "atom_delete", status: "waiting", held_call: removed.held_call }, {});
      }
      if (removed.bin !== null) {
        return untrustedToolResult(
          {
            tool: "atom_delete",
            removed: removed.removed,
            bin: removed.bin,
            in_bin: true,
            retention_days: 30,
            note: "Moved to the Bin and kept for 30 days.",
          },
          { removed: removed.removed, bin: removed.bin },
        );
      }
      return untrustedToolResult(
        { tool: "atom_delete", removed: removed.removed, bin: null, in_bin: false },
        { removed: removed.removed, bin: null },
      );
    }

    if (name === "held_call_get") {
      assertOnlyKeys(args, ["id"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      const found = await readHeldCallForAgent(kernel, asker, args.id as Id, nowFn());
      if (found === null) return toolDomainError("atom.not_found");
      return untrustedToolResult({ tool: "held_call_get", ...shownToAgent(found) }, {});
    }

    // ---- Part 2: Gateway flow discovery & execution (MC5, MC9) ----

    if (name === "flow_list") {
      assertOnlyKeys(args, ["host", "limit"]);
      let hostFilter: string | undefined;
      if (args.host !== undefined) {
        if (typeof args.host !== "string" || args.host.length === 0 || args.host.length > 253) {
          throw new JsonRpcError(-32602, "host must be a non-empty hostname string");
        }
        hostFilter = args.host.toLowerCase();
      }
      let limit = FLOW_LIST_DEFAULT_LIMIT;
      if (args.limit !== undefined) {
        if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > FLOW_LIST_MAX_LIMIT) {
          throw new JsonRpcError(-32602, `limit must be an integer between 1 and ${FLOW_LIST_MAX_LIMIT}`);
        }
        limit = args.limit;
      }

      const flowsList = await kernel.reading(tx => listRunnableFlows(tx, gateway.names, asker, hostFilter, limit));
      ctx.agentReads?.record(asker);
      const untrusted = frameFlowsPayload(flowsList, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "flow_list", count: untrusted.flows.length },
        untrusted,
      );
    }

    if (name === "flow_run") {
      assertOnlyKeys(args, ["host", "path", "method", "params", "query", "reason", "until"]);
      if (typeof args.host !== "string") {
        throw new JsonRpcError(-32602, "host must be a string");
      }
      if (typeof args.path !== "string") {
        throw new JsonRpcError(-32602, "path must be a string");
      }
      const host = args.host.toLowerCase();
      if (!isHostName(host)) {
        return toolDomainError("address.unknown");
      }
      const rawPath = args.path;
      if (!rawPath.startsWith("/") || rawPath.includes("?") || rawPath.includes("#") || rawPath.includes("\0")) {
        return toolDomainError("input.invalid");
      }
      const pathParts = partsOf(rawPath);
      const effectiveParts = pathParts.length > 0 && pathParts.at(-1) === "" ? pathParts.slice(0, -1) : pathParts;
      if (effectiveParts.length > PARTS_AT_MOST) {
        return toolDomainError("input.invalid");
      }

      const rawMethod = args.method === undefined ? "POST" : args.method;
      if (typeof rawMethod !== "string" || !(METHODS as readonly string[]).includes(rawMethod)) {
        return toolDomainError("input.invalid");
      }
      const method = rawMethod as Method;

      const query = parseFlowQuery(args.query);
      const params = parseFlowParams(args.params, method);

      if (ctx.flows === undefined || ctx.runs === undefined) {
        return toolDomainError("address.unknown");
      }

      // MC5, AG7–AG9: resolve gateway flow; for an agent whose hold rules match, keep the held call in the same transaction.
      const held = holdCtxOf();
      if (asker.agent !== undefined && held !== undefined) {
        const checked = await writingAs(kernel, asker, async tx => {
          const again = await resolveGatewayFlow(tx, gateway.names, asker, host, rawPath, method);
          if ("refusal" in again) return { kind: "refusal" as const };
          const entryName = `${again.serves.scope}/${again.serves.name}`;
          if ((await matchesHold(tx, asker, { action: "run", entry: entryName })) !== null) {
            const addr = await tx.get(again.atom);
            if (addr === null) throw new AtomError("address.unknown");
            const notice = await keepHeldCall(
              tx,
              asker,
              {
                door: "mcp",
                action: "run",
                args: { host, pathname: rawPath, method, query, params },
                snapshot: {
                  address_id: again.atom,
                  address_revision: addr.revision,
                  entry_id: again.ran.entry,
                  entry_name: entryName,
                  scope: again.serves.scope,
                  version: again.ran.version,
                  digest: again.ran.digest,
                  file: again.ran.file,
                  flow: again.ran.flow,
                },
                meta: held.meta,
              },
              held.now,
            );
            return { kind: "held" as const, notice };
          }
          return { kind: "run" as const, resolved: again };
        });
        if (checked.kind === "refusal") return toolDomainError("method.unknown");
        if (checked.kind === "held") {
          return untrustedToolResult({ tool: "flow_run", status: "waiting", held_call: checked.notice.held_call }, null);
        }
        const exec = await runGatewayFlow(
          { kernel, names: gateway.names, flows: ctx.flows, runs: ctx.runs, flowSeconds: ctx.flowSeconds },
          asker,
          host,
          rawPath,
          method,
          checked.resolved,
          query,
          params,
          hold,
        );
        if (exec.kind === "waiting") {
          let tellVal: unknown = null;
          if (exec.tell !== undefined) {
            try {
              tellVal = frameFlowValue(JSON.parse(exec.tell), LIST_LIMIT_BYTES);
            } catch {
              tellVal = frameFlowValue(exec.tell, LIST_LIMIT_BYTES);
            }
          }
          return untrustedToolResult(
            { tool: "flow_run", status: "waiting", run: { id: exec.runId }, waits: exec.waits },
            tellVal,
          );
        }
        if (exec.kind === "unkept") return toolDomainError(exec.why === "too_many" ? "run.too_many" : "flow.failed");
        const outcome = exec.outcome;
        switch (outcome.kind) {
          case "value": {
            let parsedVal: unknown;
            try {
              parsedVal = JSON.parse(outcome.text);
            } catch {
              return toolDomainError("flow.failed");
            }
            return untrustedToolResult({ tool: "flow_run", status: "ok" }, frameFlowValue(parsedVal, LIST_LIMIT_BYTES));
          }
          case "nothing":
            return untrustedToolResult({ tool: "flow_run", status: "empty" }, null);
          case "refused":
            return toolDomainError("flow.refused", {
              status: outcome.status,
              ...(outcome.name !== undefined ? { name: mcpShown(outcome.name) } : {}),
            });
          case "failed":
            return toolDomainError("flow.failed");
          case "unknown":
          case "unloadable":
            return toolDomainError("flow.unloadable");
          case "timeout":
            return toolDomainError("flow.timeout");
          case "busy":
            return toolDomainError("flow.busy", { wait: 1 });
          case "files.busy":
            return toolDomainError("files.busy", { wait: waitSeconds(outcome.retry) });
          case "files.no_space":
            return toolDomainError("files.no_space");
          case "gone":
            return toolDomainError("address.unknown");
        }
      }

      // Non-agent personal token path: internal gateway flow resolver (never hostingOf.answer() or browser F8 fromElsewhere).
      const resolved = await kernel.reading(tx => resolveGatewayFlow(tx, gateway.names, asker, host, rawPath, method));
      if ("refusal" in resolved) {
        return toolDomainError("method.unknown");
      }

      const exec = await runGatewayFlow(
        { kernel, names: gateway.names, flows: ctx.flows, runs: ctx.runs, flowSeconds: ctx.flowSeconds },
        asker,
        host,
        rawPath,
        method,
        resolved,
        query,
        params,
        hold,
      );

      if (exec.kind === "waiting") {
        let tellVal: unknown = null;
        if (exec.tell !== undefined) {
          try {
            tellVal = frameFlowValue(JSON.parse(exec.tell), LIST_LIMIT_BYTES);
          } catch {
            tellVal = frameFlowValue(exec.tell, LIST_LIMIT_BYTES);
          }
        }
        return untrustedToolResult(
          {
            tool: "flow_run",
            status: "waiting",
            run: { id: exec.runId },
            waits: exec.waits,
          },
          tellVal,
        );
      }

      if (exec.kind === "unkept") {
        return toolDomainError(exec.why === "too_many" ? "run.too_many" : "flow.failed");
      }

      const outcome = exec.outcome;
      switch (outcome.kind) {
        case "value": {
          let parsedVal: unknown;
          try {
            parsedVal = JSON.parse(outcome.text);
          } catch {
            return toolDomainError("flow.failed");
          }
          const framed = frameFlowValue(parsedVal, LIST_LIMIT_BYTES);
          return untrustedToolResult({ tool: "flow_run", status: "ok" }, framed);
        }
        case "nothing":
          return untrustedToolResult({ tool: "flow_run", status: "empty" }, null);
        case "refused":
          return toolDomainError("flow.refused", {
            status: outcome.status,
            ...(outcome.name !== undefined ? { name: mcpShown(outcome.name) } : {}),
          });
        case "failed":
          return toolDomainError("flow.failed");
        case "unknown":
        case "unloadable":
          return toolDomainError("flow.unloadable");
        case "timeout":
          return toolDomainError("flow.timeout");
        case "busy":
          return toolDomainError("flow.busy", { wait: 1 });
        case "files.busy":
          return toolDomainError("files.busy", { wait: waitSeconds(outcome.retry) });
        case "files.no_space":
          return toolDomainError("files.no_space");
        case "gone":
          return toolDomainError("address.unknown");
      }
    }

    if (name === "file_read") {
      return await handleFileRead(ctx, asker, args);
    }

    if (name === "file_write") {
      return await handleFileWrite(ctx, asker, args, holdCtxOf(), nowFn);
    }

    if (name === "tree") {
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);
      return await listGate.run(gateTarget.key, signal, () => handleTree(ctx, asker, args), {
        subKey: gateTarget.subKey,
        subWaitMax: gateTarget.subWaitMax,
      });
    }

    if (name === "grep") {
      const listGate = ctx.listGate ?? FALLBACK_LIST_GATE;
      const gateTarget = listingGateParams(asker);
      return await listGate.run(gateTarget.key, signal, () => handleGrep(ctx, asker, args), {
        subKey: gateTarget.subKey,
        subWaitMax: gateTarget.subWaitMax,
      });
    }

    throw new JsonRpcError(-32602, `Unknown tool: ${name}`);
  } catch (error) {
    if (error instanceof JsonRpcError) throw error;
    return mapDomainError(error);
  }
}

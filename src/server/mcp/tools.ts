// MC5, MC8, MC9 (Parts 1 & 2 — Read, Write, and Flow tools): static compile-time tool catalog and
// handlers delegating to the exact same kernel queries, shared `changes.ts` domain helpers, internal
// gateway flow resolver/executor, W14/W3/P18/A33 permission checks, SR11 search rate limiter, and
// W7 list-only shaping as `/api/v1`, plus MC8 hard security bans and MC9 untrusted-content framing.

import {
  AtomError,
  NAME_LIMIT,
  PAGE_LIMIT,
  type Atom,
  type FoundAtom,
  type Id,
  type JsonObject,
  type MatchRange,
  type PageAs,
  type PageRequest,
  type SearchIn,
} from "../../../contract/model";
import { strip, wordsOf } from "../../kernel/fold";
import type { Kernel, KernelReader, Place } from "../../kernel/kernel";
import { buildPassage, type SearchPath } from "../../kernel/text";
import { AppRefusal } from "../apps/refusal";
import { may, within, type Asker, type Scope } from "../asker";
import { out, readable, SECRET_FOLDERS } from "../atoms";
import { createAtom, KEPT, mayDo, moveAtom, REMOVE_AT_MOST, removeAtom, updateAtom } from "../changes";
import { directoryOf } from "../directory";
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
import type { SearchRate } from "../search/find";
import { STATUS } from "../serve";
import { TriggerRefusal } from "../triggers/refusal";
import { isA } from "../types/read";
import { TypeRefusal } from "../types/refusal";
import { VaultRefusal } from "../vault/refusal";
import {
  frameAtomPayload,
  frameFlowsPayload,
  frameFlowValue,
  frameListPayload,
  LIST_LIMIT_BYTES,
  mcpShown,
  READ_LIMIT_BYTES,
  toolDomainError,
  untrustedToolResult,
  type McpToolResult,
} from "./frame";

export const SIGN_IN_SETTINGS_URN = "settings/sign-in";

/** MC8: URN subtrees blocked as both target atom and destination `parent_id`. */
const BLOCKED_SUBTREE_URNS = ["system", "gateway", "triggers", "registry", "runs", "firings", "vault"] as const;

/** MC8: types (and any subtype extending them via T2) blocked from MCP creation/update/modification. */
const FORBIDDEN_MCP_TYPES = ["gateway.host", "gateway.address", "trigger", "atom.user", "atom.user.directory"] as const;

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
    description: "Search readable Atom records by name, text, or both. Requires an unbound token with atom.get.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Search query text." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum number of matches (1 to 50, default 20)." },
        in: { type: "string", enum: ["names", "text", "all"], description: "Where to search: names, text, or all (default all)." },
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
    description: "List root Atom records visible to this token, paginated.",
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
    description: "Create a new Atom record under an existing non-system parent Atom.",
    inputSchema: {
      type: "object",
      properties: {
        parent_id: { type: "string", minLength: 1, maxLength: 255, description: "Parent Atom ID." },
        doc: { type: "object", description: "Atom document object (must include name and type)." },
        urn: { type: ["string", "null"], description: "Optional non-reserved URN." },
        config: { type: ["object", "null"], description: "Optional Atom config object or null." },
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
      },
      required: ["id", "parent_id"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "atom_delete",
    description: "Delete an existing non-system Atom and its non-protected descendants.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 255, description: "Atom ID to delete." },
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
      },
      required: ["host", "path"],
      additionalProperties: false,
    },
    outputSchema: FLOW_RUN_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
]);

export const READ_TOOLS: readonly McpToolDefinition[] = Object.freeze(ALL_TOOLS.slice(0, 4));

/** MC5: filters static tool definitions to those compatible with the token's declared permissions (respecting P18). */
export function toolsForScope(scope: Scope): readonly McpToolDefinition[] {
  const hasGet = scope.permissions.includes("atom.get") || scope.permissions.includes("system.get");
  const hasList = scope.permissions.includes("atom.list") || scope.permissions.includes("system.list");
  const hasCreate = scope.permissions.includes("atom.create") || scope.permissions.includes("system.create");
  const hasEdit = scope.permissions.includes("atom.edit") || scope.permissions.includes("system.edit");
  const hasDelete = scope.permissions.includes("atom.delete") || scope.permissions.includes("system.delete");
  const hasOpen = scope.permissions.includes(OPEN);
  return ALL_TOOLS.filter(tool => {
    switch (tool.name) {
      case "atom_search":
        return scope.atoms === null && scope.permissions.includes("atom.get");
      case "atom_get":
        return hasGet;
      case "atom_list_roots":
        return hasList;
      case "atom_list_children":
        return hasGet && hasList;
      case "atom_create":
        return hasCreate;
      case "atom_update":
        return hasEdit;
      case "atom_move":
        return hasDelete && hasCreate;
      case "atom_delete":
        return hasDelete;
      case "flow_list":
        return hasGet && hasOpen;
      case "flow_run":
        return hasOpen;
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

/** MC8: checks whether `atom` is `settings/sign-in` (or lies below it). */
export async function isSignInSettingsAtom(kernel: KernelReader, atom: Atom): Promise<boolean> {
  const signInId = (await kernel.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
  return signInId !== null && (atom.id === signInId || atom.path.includes(signInId));
}

/** W14 + W3 + MC8: resolves an atom readable over MCP (refusing secret folders and `settings/sign-in` as null). */
export async function readableForMcp(kernel: KernelReader, asker: Asker, id: Id): Promise<Atom | null> {
  const found = await readable(kernel, asker, await kernel.get(id));
  if (found === null) return null;
  if (await isSignInSettingsAtom(kernel, found)) return null;
  return found;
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
): Promise<{ atoms: Array<Atom | { id: Id; name: string; type: string }>; next: string | null }> {
  const hidden = await out(kernel);
  const signInId = (await kernel.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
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
  const atoms: Array<Atom | { id: Id; name: string; type: string }> = [];
  for (let i = 0; i < page.atoms.length; i++) {
    const atom = page.atoms[i]!;
    if ((await hidden.ofLists(atom)) || !(await listable(atom))) continue;
    if (signInId !== null && (atom.id === signInId || atom.path.includes(signInId))) continue;
    const whole = page.held![i] && (scope === undefined || (await within(kernel, scope, "atom.get", atom, bound)));
    atoms.push(whole ? atom : { id: atom.id, name: atom.name, type: atom.type });
  }
  return { atoms, next: page.next };
}

interface SearchSeen {
  id: Id;
  name: string;
  type: string;
  path: Id[];
  names: string[];
  found: string;
  matched: MatchRange[];
  passage?: string;
}

async function searchSeenOf(kernel: KernelReader, atoms: FoundAtom[], own: Id | undefined, qWords: readonly string[]): Promise<SearchSeen[]> {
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

  const results: SearchSeen[] = [];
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
      results.push({ id: atom.id, name: atom.name, type: atom.type, path, names, found: "text", matched, passage });
    } else {
      results.push({ id: atom.id, name: atom.name, type: atom.type, path, names, found: atom.found, matched: atom.matched });
    }
  }
  return results;
}

function mapDomainError(error: unknown): McpToolResult {
  if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
    if (error.code === "permission.denied" && error.about !== undefined) {
      return toolDomainError("permission.denied", { permission: error.about });
    }
    if (error.code === "search.too_many" && /^\d+$/.test(error.about ?? "")) {
      return toolDomainError("search.too_many", { wait: Number(error.about) });
    }
    if (
      error instanceof TypeRefusal ||
      error instanceof AddressRefusal ||
      error instanceof TriggerRefusal ||
      error instanceof AppRefusal ||
      error instanceof VaultRefusal
    ) {
      return toolDomainError(error.code, error.said);
    }
    return toolDomainError(error.code);
  }
  throw error;
}

/** MC8: true when `atom` lies at or below a blocked subtree root, a W14 secret folder, `settings/sign-in`, or `userdirs` itself. */
async function isInBlockedSubtree(kernel: KernelReader, atom: Atom): Promise<boolean> {
  if (await (await out(kernel)).ofReach(atom)) return true;
  if (await isSignInSettingsAtom(kernel, atom)) return true;
  for (const urn of BLOCKED_SUBTREE_URNS) {
    const place = await kernel.placeByUrn(urn);
    if (place !== null && (atom.id === place.id || atom.path.includes(place.id))) return true;
  }
  const userdirs = await kernel.placeByUrn("userdirs");
  if (userdirs !== null && atom.id === userdirs.id) return true;
  return false;
}

/** MC8: true when `atom` is blocked as a write target (permitted as destination `parent_id` unless also in a blocked subtree). */
async function isBlockedTargetOnly(kernel: KernelReader, atom: Atom): Promise<boolean> {
  if (atom.parent_id === null) return true;
  if (atom.system) return true;
  if (atom.type === "atom.user.directory" || (await isA(kernel, atom.type, "atom.user.directory"))) return true;
  if (atom.urn !== null && (KEPT as readonly string[]).includes(atom.urn)) return true;
  return false;
}

/** MC8: true when `type` is or extends a forbidden MCP control-plane type. */
async function isForbiddenMcpType(kernel: KernelReader, type: string): Promise<boolean> {
  for (const base of FORBIDDEN_MCP_TYPES) {
    if (type === base || (await isA(kernel, type, base))) return true;
  }
  return false;
}

/**
 * MC8: blocks recursive deletion or relocation of any put-away `atom.user.directory`, `KEPT`,
 * `system: true`, or forbidden-type descendant (checking both `listedBelow` and the full subtree
 * bounded by `REMOVE_AT_MOST`). Callers MUST check `mayDo` on `atom` first so unauthorized
 * callers cannot trigger a 10,000-row scan or size oracle.
 */
async function assertNoProtectedDescendants(kernel: KernelReader, atom: Atom): Promise<void> {
  const blockedRootIds = new Set<Id>();
  for (const urn of BLOCKED_SUBTREE_URNS) {
    const place = await kernel.placeByUrn(urn);
    if (place !== null) blockedRootIds.add(place.id);
  }
  const userdirsId = (await kernel.placeByUrn("userdirs"))?.id ?? null;
  const signInId = (await kernel.placeByUrn(SIGN_IN_SETTINGS_URN))?.id ?? null;
  const hidden = await out(kernel);

  const isProtectedDesc = async (desc: Atom): Promise<boolean> => {
    if (await hidden.ofReach(desc)) return true;
    if (signInId !== null && (desc.id === signInId || desc.path.includes(signInId))) return true;
    for (const rootId of blockedRootIds) {
      if (desc.id === rootId || desc.path.includes(rootId)) return true;
    }
    if (userdirsId !== null && desc.id === userdirsId) return true;
    if (await isBlockedTargetOnly(kernel, desc)) return true;
    if (await isForbiddenMcpType(kernel, desc.type)) return true;
    return false;
  };

  const below = await kernel.listedBelow(atom.id, REMOVE_AT_MOST);
  if (below.length >= REMOVE_AT_MOST) {
    throw new AtomError("atom.too_many");
  }
  for (const listedId of below) {
    if (listedId === atom.id) continue;
    const desc = await kernel.get(listedId);
    if (desc !== null && (await isProtectedDesc(desc))) {
      throw new AtomError("permission.denied", "atom.delete");
    }
  }
  let seen = 0;
  let after: string | undefined;
  do {
    const page = await kernel.subtree(atom.id, { limit: PAGE_LIMIT, after });
    for (const desc of page.atoms) {
      if (desc.id === atom.id) continue;
      seen++;
      if (seen >= REMOVE_AT_MOST) throw new AtomError("atom.too_many");
      if (await isProtectedDesc(desc)) {
        throw new AtomError("permission.denied", "atom.delete");
      }
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
}

export interface McpToolContext {
  kernel: Kernel;
  searchRate: SearchRate;
  gateway: Gateway;
  flows?: Flows;
  runs?: Runs;
  flowSeconds: number;
}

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
): Promise<McpToolResult> {
  const { kernel, searchRate, gateway } = ctx;
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    throw new JsonRpcError(-32602, "arguments must be an object");
  }

  try {
    if (name === "atom_search") {
      assertOnlyKeys(args, ["q", "limit", "in"]);
      if (typeof args.q !== "string") {
        throw new JsonRpcError(-32602, "q must be a string");
      }
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) {
        throw new JsonRpcError(-32602, "limit must be an integer between 1 and 50");
      }
      if (args.in !== undefined && args.in !== "names" && args.in !== "text" && args.in !== "all") {
        throw new JsonRpcError(-32602, "in must be names, text, or all");
      }
      const withinMode = (args.in as SearchIn | undefined) ?? "all";
      const limit = args.limit as number | undefined;

      // SC8, A33, MC5: search requires an unbound token naming `atom.get`.
      if (asker.scope.atoms !== null || !asker.scope.permissions.includes("atom.get")) {
        return toolDomainError("permission.denied", { permission: "atom.get" });
      }
      // SR11: shared 10/s per-user search limit across REST and MCP.
      searchRate.take(asker.user);

      const found = await kernel.reading(async tx => {
        const secretPlaces: Place[] = [];
        for (const urn of SECRET_FOLDERS) {
          const place = await tx.placeByUrn(urn);
          if (place !== null) secretPlaces.push(place);
        }
        const secretIds = new Set(secretPlaces.map(place => place.id));
        const signInPlace = await tx.placeByUrn(SIGN_IN_SETTINGS_URN);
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
        const isSignIn = (place: Place): boolean =>
          signInPlace !== null && (place.id === signInPlace.id || place.path.startsWith(`${signInPlace.path}/`));
        const scope = asker.scope;
        const also = async (place: Place): Promise<boolean> =>
          !secretIds.has(place.id) &&
          !(await governedSecret(place)) &&
          !isSignIn(place) &&
          scope.permissions.includes(place.system ? "system.get" : "atom.get");
        const own = (await directoryOf(tx, asker.user))?.id;
        const { atoms, more } = await tx.findAs(asker.user, "atom.get", args.q as string, limit, also, own, withinMode);
        const qWords = wordsOf(strip((args.q as string).trim()));
        return { atoms: await searchSeenOf(tx, atoms, own, qWords), more };
      });

      const untrusted = frameListPayload(found.atoms, { more: found.more }, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_search", count: untrusted.atoms.length, more: untrusted.more ?? false },
        untrusted,
      );
    }

    if (name === "atom_get") {
      assertOnlyKeys(args, ["id"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      const atom = await kernel.reading(tx => readableForMcp(tx, asker, args.id as Id));
      if (atom === null) return toolDomainError("atom.not_found");
      const untrusted = frameAtomPayload(atom, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_get", id: atom.id, revision: atom.revision, type: atom.type },
        untrusted,
      );
    }

    if (name === "atom_list_roots") {
      assertOnlyKeys(args, ["limit", "after"]);
      const pageReq = parsePageArgs(args);
      const listed = await kernel.reading(async tx =>
        await shapeListedPage(await tx.childrenAs(asker.user, "atom.list", null, pageReq, "atom.get"), tx, asker, null),
      );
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
      const result = await kernel.reading(async tx => {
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
      });
      if ("error" in result) {
        return result.error === "permission.denied"
          ? toolDomainError("permission.denied", { permission: result.permission })
          : toolDomainError("atom.not_found");
      }
      const untrusted = frameListPayload(result.listed.atoms, { next: result.listed.next }, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_list_children", parent_id: args.id, count: untrusted.atoms.length, has_next: result.listed.next !== null },
        untrusted,
      );
    }

    // ---- Part 2: Write tools (MC5, MC8, MC9) ----

    if (name === "atom_create") {
      assertOnlyKeys(args, ["parent_id", "doc", "urn", "config"]);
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

      const made = await kernel.transaction(async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST (zero existence oracle).
        const parent = await readableForMcp(tx, asker, parentId);
        if (parent === null) throw new AtomError("atom.not_found");
        if (await isInBlockedSubtree(tx, parent)) throw new AtomError("permission.denied", "atom.create");
        if (doc.system === true) throw new AtomError("permission.denied", "system.create");
        if (typeof doc.type === "string" && (await isForbiddenMcpType(tx, doc.type))) {
          throw new AtomError("permission.denied", "atom.create");
        }
        return await createAtom(tx, asker, gateway, body);
      }, asker.user);

      const untrusted = frameAtomPayload(made, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_create", id: made.id, revision: made.revision, type: made.type },
        untrusted,
      );
    }

    if (name === "atom_update") {
      assertOnlyKeys(args, ["id", "doc", "urn", "config", "revision"]);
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

      const changed = await kernel.transaction(async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST (zero existence oracle).
        const target = await readableForMcp(tx, asker, id);
        if (target === null) throw new AtomError("atom.not_found");
        if ((await isInBlockedSubtree(tx, target)) || (await isBlockedTargetOnly(tx, target))) {
          throw new AtomError("permission.denied", "atom.edit");
        }
        if (await isForbiddenMcpType(tx, target.type)) {
          throw new AtomError("permission.denied", "atom.edit");
        }
        if (doc !== undefined) {
          if ((doc.system === true) !== target.system) {
            throw new AtomError("permission.denied", "system.create");
          }
          if (typeof doc.type === "string" && (await isForbiddenMcpType(tx, doc.type))) {
            throw new AtomError("permission.denied", "atom.edit");
          }
        }
        return await updateAtom(tx, asker, gateway, id, body, expecting);
      }, asker.user);

      const untrusted = frameAtomPayload(changed, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_update", id: changed.id, revision: changed.revision, type: changed.type },
        untrusted,
      );
    }

    if (name === "atom_move") {
      assertOnlyKeys(args, ["id", "parent_id"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      if (args.parent_id !== null && !validAtomId(args.parent_id)) {
        throw new JsonRpcError(-32602, "parent_id must be a non-empty valid atom ID");
      }

      const id = args.id as Id;
      const parentId = args.parent_id as Id | null;

      const moved = await kernel.transaction(async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST on both `id` and `parent_id`.
        const target = await readableForMcp(tx, asker, id);
        if (target === null) throw new AtomError("atom.not_found");
        if (parentId === null) throw new AtomError("permission.denied", "system.create");
        const dest = await readableForMcp(tx, asker, parentId);
        if (dest === null) throw new AtomError("atom.not_found");

        if ((await isInBlockedSubtree(tx, target)) || (await isBlockedTargetOnly(tx, target)) || (await isForbiddenMcpType(tx, target.type))) {
          throw new AtomError("permission.denied", "atom.delete");
        }
        if (await isInBlockedSubtree(tx, dest)) {
          throw new AtomError("permission.denied", "atom.create");
        }
        // MC8: refuse any cross-governance move requiring `atom.share` (W2, P21), even for administrators.
        const governs = await tx.governing(target.id);
        if (governs !== target.id && governs !== (await tx.governing(dest.id))) {
          throw new AtomError("permission.denied", "atom.share");
        }
        // Check move permissions BEFORE scanning descendants (no read-only scan DoS or size oracle).
        await mayDo(tx, asker, "atom.delete", target);
        await mayDo(tx, asker, "atom.create", dest);
        // MC8: refuse relocating any folder containing protected descendants.
        await assertNoProtectedDescendants(tx, target);
        return await moveAtom(tx, asker, gateway, id, { parent_id: parentId });
      }, asker.user);

      const untrusted = frameAtomPayload(moved, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_move", id: moved.id, parent_id: moved.parent_id, revision: moved.revision, type: moved.type },
        untrusted,
      );
    }

    if (name === "atom_delete") {
      assertOnlyKeys(args, ["id"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }

      const id = args.id as Id;
      const removed = await kernel.transaction(async tx => {
        // MC8 exact refusal order: W14 + W3 + settings/sign-in FIRST (zero existence oracle).
        const target = await readableForMcp(tx, asker, id);
        if (target === null) throw new AtomError("atom.not_found");
        if ((await isInBlockedSubtree(tx, target)) || (await isBlockedTargetOnly(tx, target)) || (await isForbiddenMcpType(tx, target.type))) {
          throw new AtomError("permission.denied", "atom.delete");
        }
        // Check `atom.delete` on target BEFORE scanning descendants (no read-only scan DoS or size oracle).
        await mayDo(tx, asker, "atom.delete", target);
        await assertNoProtectedDescendants(tx, target);
        return await removeAtom(tx, asker, id);
      }, asker.user);

      return untrustedToolResult({ tool: "atom_delete", removed: removed.removed }, { removed: removed.removed });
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
      const untrusted = frameFlowsPayload(flowsList, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "flow_list", count: untrusted.flows.length },
        untrusted,
      );
    }

    if (name === "flow_run") {
      assertOnlyKeys(args, ["host", "path", "method", "params", "query"]);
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

      // MC5: internal gateway flow resolver (never hostingOf.answer() or browser F8 fromElsewhere).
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
          return toolDomainError("flow.busy");
        case "files.busy":
          return toolDomainError("files.busy");
        case "files.no_space":
          return toolDomainError("files.no_space");
        case "gone":
          return toolDomainError("address.unknown");
      }
    }

    throw new JsonRpcError(-32602, `Unknown tool: ${name}`);
  } catch (error) {
    if (error instanceof JsonRpcError) throw error;
    return mapDomainError(error);
  }
}

// MC5, MC8, MC9 (Part 1 — Read tools): static compile-time tool catalog and read handlers
// delegating to the exact same kernel queries, W14/W3/P18/A33 permission checks, SR11 search rate
// limiter, and W7 list-only shaping as `/api/v1`, plus MC8 (`settings/sign-in`) hiding and MC9
// untrusted-content framing with structural truncation.

import {
  AtomError,
  NAME_LIMIT,
  PAGE_LIMIT,
  type Atom,
  type FoundAtom,
  type Id,
  type MatchRange,
  type PageAs,
  type PageRequest,
  type SearchIn,
} from "../../../contract/model";
import { strip, wordsOf } from "../../kernel/fold";
import type { Kernel, Place } from "../../kernel/kernel";
import { buildPassage, type SearchPath } from "../../kernel/text";
import { may, within, type Asker, type Scope } from "../asker";
import { out, readable, SECRET_FOLDERS } from "../atoms";
import { directoryOf } from "../directory";
import type { SearchRate } from "../search/find";
import { STATUS } from "../serve";
import {
  frameAtomPayload,
  frameListPayload,
  LIST_LIMIT_BYTES,
  READ_LIMIT_BYTES,
  toolDomainError,
  untrustedToolResult,
  type McpToolResult,
} from "./frame";

export const SIGN_IN_SETTINGS_URN = "settings/sign-in";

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

/** MC5, MC9: 100% static compile-time tool catalog (Part 1 read tools). Zero user data is ever interpolated. */
export const READ_TOOLS: readonly McpToolDefinition[] = Object.freeze([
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
]);

/** MC5: filters static tool definitions to those compatible with the token's declared permissions (respecting P18). */
export function toolsForScope(scope: Scope): readonly McpToolDefinition[] {
  const hasGet = scope.permissions.includes("atom.get") || scope.permissions.includes("system.get");
  const hasList = scope.permissions.includes("atom.list") || scope.permissions.includes("system.list");
  return READ_TOOLS.filter(tool => {
    switch (tool.name) {
      case "atom_search":
        return scope.atoms === null && scope.permissions.includes("atom.get");
      case "atom_get":
        return hasGet;
      case "atom_list_roots":
        return hasList;
      case "atom_list_children":
        return hasGet && hasList;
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
export function isSignInSettingsAtom(kernel: Kernel, atom: Atom): boolean {
  const signInId = kernel.placeByUrn(SIGN_IN_SETTINGS_URN)?.id ?? null;
  return signInId !== null && (atom.id === signInId || atom.path.includes(signInId));
}

/** W14 + W3 + MC8: resolves an atom readable over MCP (refusing secret folders and `settings/sign-in` as null). */
export function readableForMcp(kernel: Kernel, asker: Asker, id: Id): Atom | null {
  const found = readable(kernel, asker, kernel.get(id));
  if (found === null) return null;
  if (isSignInSettingsAtom(kernel, found)) return null;
  return found;
}

/**
 * Shared W7 + A33 + W14 + MC8 page shaping for `atom_list_roots`, `atom_list_children`, and `resources/list`.
 * Never leaks secret-folder contents or `settings/sign-in`, and trims `atom.list`-only items to `{ id, name, type }`.
 */
export function shapeListedPage(
  page: PageAs,
  kernel: Kernel,
  asker: Asker,
  top: Id | null,
): { atoms: Array<Atom | { id: Id; name: string; type: string }>; next: string | null } {
  const hidden = out(kernel);
  const signInId = kernel.placeByUrn(SIGN_IN_SETTINGS_URN)?.id ?? null;
  const scope = asker.scope;
  const lists = new Map<Id, boolean>();
  const bound = new Map<Id, boolean>();
  const listable = (atom: Atom): boolean => {
    if (scope === undefined || atom.id === top) return true;
    const known = lists.get(atom.id);
    if (known !== undefined) return known;
    const parent = atom.parent_id === null || atom.parent_id === top ? null : kernel.get(atom.parent_id);
    const yes = within(kernel, scope, "atom.list", atom, bound) && (parent === null || listable(parent));
    lists.set(atom.id, yes);
    return yes;
  };
  const atoms = page.atoms.flatMap((atom, i) => {
    if (hidden.ofLists(atom) || !listable(atom)) return [];
    if (signInId !== null && (atom.id === signInId || atom.path.includes(signInId))) return [];
    const whole = page.held![i] && (scope === undefined || within(kernel, scope, "atom.get", atom, bound));
    return [whole ? atom : { id: atom.id, name: atom.name, type: atom.type }];
  });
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

function searchSeenOf(kernel: Kernel, atoms: FoundAtom[], own: Id | undefined, qWords: readonly string[]): SearchSeen[] {
  const known = new Map<Id, string>(atoms.map(atom => [atom.id, atom.name]));
  const pathsByType = new Map<string, SearchPath[]>();
  const pathsFor = (type: string): SearchPath[] => {
    let cached = pathsByType.get(type);
    if (cached === undefined) {
      cached = kernel.searchPathsOf(type);
      pathsByType.set(type, cached);
    }
    return cached;
  };

  return atoms.map(atom => {
    const at = own === undefined ? -1 : atom.path.indexOf(own);
    const path = at === -1 ? atom.path : atom.path.slice(at);
    const names = path.map(id => {
      let name = known.get(id);
      if (name === undefined) {
        name = kernel.place(id)?.name ?? "";
        known.set(id, name);
      }
      return name;
    });
    if (atom.found === "text") {
      const { passage, matched } = buildPassage(atom.doc, pathsFor(atom.type), qWords);
      return { id: atom.id, name: atom.name, type: atom.type, path, names, found: "text", matched, passage };
    }
    return { id: atom.id, name: atom.name, type: atom.type, path, names, found: atom.found, matched: atom.matched };
  });
}

function mapDomainError(error: unknown): McpToolResult {
  if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
    if (error.code === "permission.denied" && error.about !== undefined) {
      return toolDomainError("permission.denied", { permission: error.about });
    }
    if (error.code === "search.too_many" && /^\d+$/.test(error.about ?? "")) {
      return toolDomainError("search.too_many", { wait: Number(error.about) });
    }
    return toolDomainError(error.code);
  }
  throw error;
}

/** MC5, MC8, MC9: dispatches a Part 1 read tool call. */
export function callReadTool(
  kernel: Kernel,
  asker: Asker & { how: "token"; scope: Scope },
  name: string,
  rawArgs: unknown,
  searchRate: SearchRate,
): McpToolResult {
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

      const found = kernel.reading(() => {
        const secretPlaces = SECRET_FOLDERS.map(urn => kernel.placeByUrn(urn)).filter((place): place is Place => place !== null);
        const secretIds = new Set(secretPlaces.map(place => place.id));
        const signInPlace = kernel.placeByUrn(SIGN_IN_SETTINGS_URN);
        const rbac = kernel.placeByUrn("rbac");
        const underSecret = (path: string): boolean => secretPlaces.some(folder => path === folder.path || path.startsWith(`${folder.path}/`));
        const governedSecret = (place: Place): boolean => {
          if (rbac === null) return false;
          const prefix = `${rbac.path}/`;
          if (!place.path.startsWith(prefix)) return false;
          const rest = place.path.slice(prefix.length);
          const listId = rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : rest;
          const list = listId === place.id ? place : kernel.place(listId);
          if (list === null || list.type !== "atom.rbac") return false;
          const target = kernel.place(list.name);
          return target !== null && underSecret(target.path);
        };
        const isSignIn = (place: Place): boolean =>
          signInPlace !== null && (place.id === signInPlace.id || place.path.startsWith(`${signInPlace.path}/`));
        const scope = asker.scope;
        const also = (place: Place): boolean =>
          !secretIds.has(place.id) &&
          !governedSecret(place) &&
          !isSignIn(place) &&
          scope.permissions.includes(place.system ? "system.get" : "atom.get");
        const own = directoryOf(kernel, asker.user)?.id;
        const { atoms, more } = kernel.findAs(asker.user, "atom.get", args.q as string, limit, also, own, withinMode);
        const qWords = wordsOf(strip((args.q as string).trim()));
        return { atoms: searchSeenOf(kernel, atoms, own, qWords), more };
      });

      const untrusted = frameListPayload(found.atoms, { more: found.more }, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_search", count: untrusted.atoms.length, more: untrusted.more ?? false },
        untrusted as unknown as Record<string, unknown>,
      );
    }

    if (name === "atom_get") {
      assertOnlyKeys(args, ["id"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      const atom = kernel.reading(() => readableForMcp(kernel, asker, args.id as Id));
      if (atom === null) return toolDomainError("atom.not_found");
      const untrusted = frameAtomPayload(atom, READ_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_get", id: atom.id, revision: atom.revision, type: atom.type },
        untrusted as unknown as Record<string, unknown>,
      );
    }

    if (name === "atom_list_roots") {
      assertOnlyKeys(args, ["limit", "after"]);
      const pageReq = parsePageArgs(args);
      const listed = kernel.reading(() =>
        shapeListedPage(kernel.childrenAs(asker.user, "atom.list", null, pageReq, "atom.get"), kernel, asker, null),
      );
      const untrusted = frameListPayload(listed.atoms, { next: listed.next }, LIST_LIMIT_BYTES);
      return untrustedToolResult(
        { tool: "atom_list_roots", count: untrusted.atoms.length, has_next: listed.next !== null },
        untrusted as unknown as Record<string, unknown>,
      );
    }

    if (name === "atom_list_children") {
      assertOnlyKeys(args, ["id", "limit", "after"]);
      if (!validAtomId(args.id)) {
        throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
      }
      const pageReq = parsePageArgs(args);
      const result = kernel.reading(() => {
        // W14 + W3 + MC8 before permission.denied (zero existence oracle).
        if (readableForMcp(kernel, asker, args.id as Id) === null) {
          return { error: "atom.not_found" as const };
        }
        if (!may(kernel, asker, "atom.list", args.id as Id)) {
          return { error: "permission.denied" as const, permission: "atom.list" };
        }
        return {
          listed: shapeListedPage(
            kernel.childrenAs(asker.user, "atom.list", args.id as Id, pageReq, "atom.get"),
            kernel,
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
        untrusted as unknown as Record<string, unknown>,
      );
    }

    throw new JsonRpcError(-32602, `Unknown tool: ${name}`);
  } catch (error) {
    if (error instanceof JsonRpcError) throw error;
    return mapDomainError(error);
  }
}

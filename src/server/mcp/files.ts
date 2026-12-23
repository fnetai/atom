// FL11, FL12, FL18: MCP file tools (`file_read`, `file_write`, `tree`, `grep`), POSIX path
// normalization/resolution without URL decoding, same-`WriteTx` atomicity, W3/W14/MC8 bans,
// AG2/AG9/AG13/AG17 agent invariants, MC9 untrusted-content framing, and bounded scans.

import { AtomError, DEPTH_LIMIT, NAME_LIMIT, type Atom, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, Place } from "../../kernel/kernel";
import { askedBy, may, type Asker, type Scope } from "../asker";
import { out, SECRET_FOLDERS } from "../atoms";
import { createAtom, updateAtom, type HoldContext } from "../changes";
import { directoryOf } from "../directory";
import { fileKindOf, type FileKind } from "../files/prepare";
import { isHeldNotice } from "../agents/held";
import { BLOCKED_SUBTREE_URNS, refuseCreate, refuseUpdate, SIGN_IN_SETTINGS_URN } from "./bans";
import {
  LIST_LIMIT_BYTES,
  mcpJsonStringify,
  mcpShown,
  mcpText,
  READ_LIMIT_BYTES,
  sanitizeStructured,
  sliceCodePoints,
  sliceUtf8Safe,
  toolDomainError,
  untrustedToolResult,
  type McpToolResult,
} from "./frame";
import { JsonRpcError, readableForMcp, type McpToolContext, type McpToolDefinition } from "./tools";

export const FILE_READ_MAX_LENGTH = 65_536;
export const TREE_DEFAULT_DEPTH = 2;
export const TREE_MAX_DEPTH = 5;
export const TREE_DEFAULT_LIMIT = 100;
export const TREE_MAX_LIMIT = 200;
export const TREE_MAX_VISITED = 1_000;
export const GREP_PATTERN_MAX = 128;
export const GREP_DEFAULT_LIMIT = 20;
export const GREP_MAX_LIMIT = 50;
export const GREP_MAX_VISITED = 1_000;
export const GREP_MAX_FILES = 500;
export const GREP_MAX_BYTES = 16 * 1024 * 1024;
export const GREP_SNIPPET_MAX_CHARS = 200;
const GREP_GET_BATCH = 20;
const MAX_REVISION = 999_999_999_999_999;

/** FL12: closed 5-type set accepted by `file_write`'s optional `type` parameter. */
export const ALLOWED_FILE_TYPES = new Set([
  "atom.file",
  "atom.file.markdown",
  "atom.file.text",
  "atom.file.json",
  "atom.file.yaml",
]);

/** FL11, R13, MK13, MC9: NUL, C0, DEL, C1, BiDi override/isolate/BOM, and Unicode Tag characters. */
const FORBIDDEN_PATH_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]|[\u{E0000}-\u{E007F}]/u;
/** FL12: control characters forbidden in `grep` patterns. */
const GREP_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

const DEFAULT_CONTENT_TYPE_BY_KIND: Record<FileKind, string> = {
  file: "text/plain",
  markdown: "text/markdown",
  text: "text/plain",
  json: "application/json",
  yaml: "application/yaml",
};

const UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    trusted: { type: "object" },
    untrusted_data: { type: "object" },
    trust_boundary: { type: "string" },
  },
  required: ["trusted", "untrusted_data", "trust_boundary"],
};

/** FL12: static compile-time MCP tool definitions for `file_read`, `file_write`, `tree`, and `grep`. */
export const FILE_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: "file_read",
    description: "Read UTF-8 text and derived metadata from a readable atom.file (or subtype) by path or ID, with code-point pagination.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "POSIX-style path (relative to My Atoms, or leading / from readable roots). Mutually exclusive with id." },
        id: { type: "string", minLength: 1, maxLength: 255, description: "Atom ID of the file to read. Mutually exclusive with path." },
        offset: { type: "integer", minimum: 0, description: "Starting Unicode code-point offset (default 0)." },
        length: { type: "integer", minimum: 1, maximum: FILE_READ_MAX_LENGTH, description: "Maximum Unicode code points to return (1 to 65536, default 65536)." },
      },
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "file_write",
    description: "Create or update an atom.file (or subtype) by path or ID with UTF-8 text and optional optimistic revision check.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "POSIX-style path (relative to My Atoms, or leading / from readable roots). Mutually exclusive with id." },
        id: { type: "string", minLength: 1, maxLength: 255, description: "Existing file Atom ID to update. Mutually exclusive with path." },
        text: { type: "string", description: "UTF-8 file content to write." },
        type: {
          type: "string",
          enum: ["atom.file", "atom.file.markdown", "atom.file.text", "atom.file.json", "atom.file.yaml"],
          description: "Optional file type (inferred from extension on create; preserved on update when omitted).",
        },
        content_type: { type: "string", minLength: 3, maxLength: 129, description: "Optional lowercase ASCII media type." },
        revision: { type: "integer", minimum: 1, description: "Expected current revision for optimistic concurrency check on updates." },
        reason: { type: "string", maxLength: 200, description: "Optional plain-text reason when an agent call may wait for approval." },
        until: { type: "string", description: "Optional ISO-8601 wait deadline (5 minutes to 7 days) when an agent call is held." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "tree",
    description: "List a bounded hierarchy of readable non-system atoms under a path, ID, or My Atoms.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Optional root path (defaults to My Atoms when both path and id are omitted)." },
        id: { type: "string", minLength: 1, maxLength: 255, description: "Optional root Atom ID (mutually exclusive with path)." },
        depth: { type: "integer", minimum: 1, maximum: TREE_MAX_DEPTH, description: "Maximum traversal depth (1 to 5, default 2)." },
        limit: { type: "integer", minimum: 1, maximum: TREE_MAX_LIMIT, description: "Maximum nodes to return (1 to 200, default 100)." },
      },
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "grep",
    description: "Search readable atom.file text under a path, ID, or My Atoms for a fixed literal substring.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, maxLength: GREP_PATTERN_MAX, description: "Fixed literal substring to find (1 to 128 non-control characters)." },
        path: { type: "string", minLength: 1, description: "Optional root path (defaults to My Atoms when both path and id are omitted)." },
        id: { type: "string", minLength: 1, maxLength: 255, description: "Optional root Atom ID (mutually exclusive with path)." },
        case_sensitive: { type: "boolean", description: "Match case strictly when true (default false)." },
        limit: { type: "integer", minimum: 1, maximum: GREP_MAX_LIMIT, description: "Maximum matches to return (1 to 50, default 20)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    outputSchema: UNTRUSTED_ENVELOPE_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
]);

export interface ParsedFilePath {
  absolute: boolean;
  segments: string[];
}

/**
 * FL11: validates and splits a POSIX-style atom path without ever URL-decoding it.
 * Rejects empty paths, trailing `/`, `.`, `..`, `//`, `\`, NUL/C0/C1/BiDi/Tag chars,
 * segments > NAME_LIMIT bytes, and depth > DEPTH_LIMIT (64).
 */
export function parseFilePath(raw: string): ParsedFilePath {
  if (raw.length === 0 || raw === "/" || raw.endsWith("/") || raw.includes("\\") || raw.includes("//")) {
    throw new AtomError("input.invalid", "invalid path");
  }
  if (!raw.isWellFormed() || FORBIDDEN_PATH_CHARS.test(raw)) {
    throw new AtomError("input.invalid", "invalid path characters");
  }
  const absolute = raw.startsWith("/");
  const body = absolute ? raw.slice(1) : raw;
  const segments = body.split("/");
  if (segments.length === 0 || segments.length > DEPTH_LIMIT) {
    throw new AtomError("input.invalid", "path depth out of bounds");
  }
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === ".." || Buffer.byteLength(seg, "utf8") > NAME_LIMIT) {
      throw new AtomError("input.invalid", "invalid path segment");
    }
  }
  return { absolute, segments };
}

interface FileMcpBans {
  /** Subtree roots where the atom and every descendant are prohibited for BOTH reads and writes (`FL11`). */
  subtreeIds: Set<Id>;
  /** Exact atoms prohibited (cannot be targeted or traversed through, e.g. `userdirs` itself). */
  exactIds: Set<Id>;
  /** `W14` secret-folder helper (including `rbac`-governed secret grant lists). */
  hidden: Awaited<ReturnType<typeof out>>;
}

async function loadFileMcpBans(tx: KernelReader): Promise<FileMcpBans> {
  const subtreeUrns = new Set<string>([...BLOCKED_SUBTREE_URNS, ...SECRET_FOLDERS, SIGN_IN_SETTINGS_URN]);
  const subtreeIds = new Set<Id>();
  for (const urn of subtreeUrns) {
    const place = await tx.placeByUrn(urn);
    if (place !== null) subtreeIds.add(place.id);
  }
  const exactIds = new Set<Id>();
  const userdirs = await tx.placeByUrn("userdirs");
  if (userdirs !== null) exactIds.add(userdirs.id);
  const hidden = await out(tx);
  return { subtreeIds, exactIds, hidden };
}

async function isBannedAtom(bans: FileMcpBans, atom: Atom): Promise<boolean> {
  if (bans.exactIds.has(atom.id)) return true;
  for (const seg of atom.path) {
    if (bans.subtreeIds.has(seg)) return true;
  }
  return await bans.hidden.ofReach(atom);
}

/** FL11, W3, W14, MC8: resolves an atom readable by MCP file tools (banning W14, settings/sign-in, MC8 subtrees, and userdirs itself). */
async function readableForFileMcp(
  tx: KernelReader,
  asker: Asker & { how: "token"; scope: Scope },
  id: Id,
  bans: FileMcpBans,
): Promise<Atom | null> {
  const atom = await readableForMcp(tx, asker, id);
  if (atom === null) return null;
  if (await isBannedAtom(bans, atom)) return null;
  return atom;
}

/** FL11: resolves the first segment of a leading-`/` path from roots readable within `scope.atoms` / agent places (`A33`, `AG2`). */
async function resolveAbsoluteRoot(
  tx: KernelReader,
  asker: Asker & { how: "token"; scope: Scope },
  firstSegment: string,
  bans: FileMcpBans,
): Promise<Atom | null> {
  if (asker.scope.atoms === null) {
    const root = await tx.child(null, firstSegment);
    if (root === null) return null;
    return await readableForFileMcp(tx, asker, root.id, bans);
  }

  // Bound token / place-scoped agent: leading `/` resolves from the caller's readable maximal `scope.atoms` places.
  const readablePlaces: Atom[] = [];
  const seen = new Set<Id>();
  for (const placeId of asker.scope.atoms) {
    if (seen.has(placeId)) continue;
    seen.add(placeId);
    const atom = await readableForFileMcp(tx, asker, placeId, bans);
    if (atom !== null) readablePlaces.push(atom);
  }
  const readableIds = new Set(readablePlaces.map(a => a.id));
  const maximal = readablePlaces.filter(atom => !atom.path.slice(0, -1).some(anc => readableIds.has(anc)));
  const matches = maximal.filter(atom => atom.name === firstSegment);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new AtomError("input.invalid", "ambiguous root path; address by id");
  }
  return matches[0]!;
}

/** FL11: walks `segments` under `start`, verifying every segment inside the active transaction (`W3`/`W14`/`MC8`/`AG2`). */
async function walkSegments(
  tx: KernelReader,
  asker: Asker & { how: "token"; scope: Scope },
  start: Atom,
  segments: readonly string[],
  bans: FileMcpBans,
): Promise<Atom | null> {
  let cur = start;
  for (const seg of segments) {
    const child = await tx.child(cur.id, seg);
    if (child === null) return null;
    const next = await readableForFileMcp(tx, asker, child.id, bans);
    if (next === null) return null;
    cur = next;
  }
  return cur;
}

/** FL11: resolves a relative or leading-`/` path inside the active transaction (`W3`/`W14`/`MC8`/`AG2`). */
async function resolvePathAtom(
  tx: KernelReader,
  asker: Asker & { how: "token"; scope: Scope },
  parsed: ParsedFilePath,
  bans: FileMcpBans,
): Promise<Atom | null> {
  if (parsed.absolute) {
    const root = await resolveAbsoluteRoot(tx, asker, parsed.segments[0]!, bans);
    if (root === null) return null;
    return await walkSegments(tx, asker, root, parsed.segments.slice(1), bans);
  }
  const ownDir = await directoryOf(tx, asker.user);
  if (ownDir === null) return null;
  const start = await readableForFileMcp(tx, asker, ownDir.id, bans);
  if (start === null) return null;
  return await walkSegments(tx, asker, start, parsed.segments, bans);
}

/**
 * Computes a `W3`-safe display path for a readable atom:
 * - Relative to caller's readable `My Atoms` when inside `My Atoms` (returns `""` for `My Atoms` itself).
 * - Leading-`/` stopping at the highest readable non-banned ancestor otherwise (so place-scoped agents
 *   get `"/Work/notes.md"` without leaking `My Atoms` or `userdirs`, and shared roots get `"/Shared/notes.md"`).
 */
async function displayPathOf(
  tx: KernelReader,
  asker: Asker & { how: "token"; scope: Scope },
  atom: Atom,
  bans: FileMcpBans,
): Promise<string> {
  const ownDir = await directoryOf(tx, asker.user);
  const ownReadable = ownDir !== null ? (await readableForFileMcp(tx, asker, ownDir.id, bans)) !== null : false;
  if (ownReadable && ownDir !== null && atom.id === ownDir.id) {
    return "";
  }
  const names: string[] = [atom.name];
  for (let i = atom.path.length - 2; i >= 0; i--) {
    const ancId = atom.path[i]!;
    if (ownDir !== null && ancId === ownDir.id) {
      if (ownReadable) return names.join("/");
      return `/${names.join("/")}`;
    }
    const anc = await readableForFileMcp(tx, asker, ancId, bans);
    if (anc === null) {
      return `/${names.join("/")}`;
    }
    names.unshift(anc.name);
  }
  return `/${names.join("/")}`;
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
  return v.isWellFormed();
}

type TargetRef =
  | { kind: "id"; id: Id }
  | { kind: "path"; parsed: ParsedFilePath }
  | { kind: "default" };

function parseTargetArgs(args: Record<string, unknown>, allowDefault: boolean): TargetRef {
  const hasId = args.id !== undefined;
  const hasPath = args.path !== undefined;
  if (hasId && hasPath) {
    throw new AtomError("input.invalid", "pass either path or id, not both");
  }
  if (!hasId && !hasPath) {
    if (allowDefault) return { kind: "default" };
    throw new AtomError("input.invalid", "either path or id is required");
  }
  if (hasId) {
    if (!validAtomId(args.id)) {
      throw new JsonRpcError(-32602, "id must be a non-empty valid atom ID");
    }
    return { kind: "id", id: args.id };
  }
  if (typeof args.path !== "string") {
    throw new JsonRpcError(-32602, "path must be a string");
  }
  return { kind: "path", parsed: parseFilePath(args.path) };
}

async function resolveTargetAtom(
  tx: KernelReader,
  asker: Asker & { how: "token"; scope: Scope },
  target: TargetRef,
  bans: FileMcpBans,
): Promise<Atom | null> {
  if (target.kind === "id") {
    return await readableForFileMcp(tx, asker, target.id, bans);
  }
  if (target.kind === "path") {
    return await resolvePathAtom(tx, asker, target.parsed, bans);
  }
  const ownDir = await directoryOf(tx, asker.user);
  if (ownDir === null) return null;
  return await readableForFileMcp(tx, asker, ownDir.id, bans);
}

/** Slices `text` by Unicode code points `[offset, offset + maxLength)` without ever splitting UTF-16 surrogate pairs. */
function sliceCodePointWindow(
  text: string,
  offset: number,
  maxLength: number,
): { slice: string; totalLength: number; returnedLength: number; truncatedByLength: boolean } {
  let cpIndex = 0;
  let startUnit = -1;
  let endUnit = -1;
  let i = 0;
  while (i < text.length) {
    if (cpIndex === offset) startUnit = i;
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    i += step;
    cpIndex++;
    if (cpIndex === offset + maxLength) endUnit = i;
  }
  const totalLength = cpIndex;
  if (offset >= totalLength || startUnit === -1) {
    return { slice: "", totalLength, returnedLength: 0, truncatedByLength: false };
  }
  const effectiveEnd = endUnit === -1 ? text.length : endUnit;
  const returnedLength = Math.min(maxLength, totalLength - offset);
  return {
    slice: text.slice(startUnit, effectiveEnd),
    totalLength,
    returnedLength,
    truncatedByLength: offset + returnedLength < totalLength,
  };
}

/** Structurally shrinks a JSON value when even `text: ""` plus `fields` exceeds `READ_LIMIT_BYTES`. */
function shrinkForEnvelope(value: unknown, maxStrBytes: number, maxArr: number, maxKeys: number, depth = 0): unknown {
  if (typeof value === "string") {
    const cut = sliceUtf8Safe(value, maxStrBytes);
    return cut.length < value.length ? `${cut}…` : cut;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 8) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, maxArr).map(item => shrinkForEnvelope(item, maxStrBytes, maxArr, maxKeys, depth + 1));
  }
  const outObj: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (let i = 0; i < Math.min(entries.length, maxKeys); i++) {
    const [k, v] = entries[i]!;
    Object.defineProperty(outObj, k, {
      value: shrinkForEnvelope(v, maxStrBytes, maxArr, maxKeys, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return outObj;
}

function derivedFileFields(kind: FileKind, doc: JsonObject): Record<string, unknown> {
  if (kind === "markdown") {
    return {
      fields: doc.fields !== undefined && doc.fields !== null ? sanitizeStructured(doc.fields) : null,
      frontmatter_error: typeof doc.frontmatter_error === "string" ? mcpText(doc.frontmatter_error) : null,
    };
  }
  if (kind === "json" || kind === "yaml") {
    return {
      parse_error: typeof doc.parse_error === "string" ? mcpText(doc.parse_error) : null,
    };
  }
  return {};
}

function fitUntrustedWithin(payload: Record<string, unknown>, limitBytes: number): { payload: Record<string, unknown>; shrunk: boolean } {
  if (Buffer.byteLength(mcpJsonStringify(payload), "utf8") <= limitBytes) {
    return { payload, shrunk: false };
  }
  if (Object.hasOwn(payload, "fields") && payload.fields !== null) {
    const schedules: Array<[number, number, number]> = [
      [2048, 32, 32],
      [512, 16, 16],
      [128, 8, 8],
    ];
    for (const [s, a, k] of schedules) {
      const candidate = { ...payload, fields: shrinkForEnvelope(payload.fields, s, a, k) };
      if (Buffer.byteLength(mcpJsonStringify(candidate), "utf8") <= limitBytes) {
        return { payload: candidate, shrunk: true };
      }
    }
    const dropped = { ...payload, fields: null };
    if (Buffer.byteLength(mcpJsonStringify(dropped), "utf8") <= limitBytes) {
      return { payload: dropped, shrunk: true };
    }
  }
  return { payload, shrunk: true };
}

/** FL12: infers file subtype from filename extension on `file_write` create when `type` is omitted. */
export function inferFileType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "atom.file.markdown";
  if (lower.endsWith(".json")) return "atom.file.json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "atom.file.yaml";
  return "atom.file.text";
}

function scopeAllowsPlace(scope: Scope, place: Place, permission: string): boolean {
  const asked = place.system === 1 && permission.startsWith("atom.") ? `system.${permission.slice(5)}` : permission;
  return scope.permissions.includes(asked);
}

/** Builds a bounded `<= GREP_SNIPPET_MAX_CHARS` code-point snippet around a literal match without splitting surrogate pairs. */
function buildGrepSnippet(line: string, matchIndexInHay: number, matchLenInHay: number, haySameLength: boolean): string {
  const source = line;
  const totalCps = [...source].length;
  if (totalCps <= GREP_SNIPPET_MAX_CHARS) {
    return sliceCodePoints(mcpText(source), GREP_SNIPPET_MAX_CHARS);
  }
  // Choose a safe UTF-16 window centered on the match, then clamp to GREP_SNIPPET_MAX_CHARS after MC9 escaping.
  const anchor = haySameLength ? Math.max(0, Math.min(source.length, matchIndexInHay)) : 0;
  const half = Math.floor((GREP_SNIPPET_MAX_CHARS - Math.min(matchLenInHay, 80)) / 2);
  let start = Math.max(0, anchor - half);
  if (start > 0) {
    const c = source.charCodeAt(start);
    if (c >= 0xdc00 && c <= 0xdfff) start--;
  }
  const windowed = sliceCodePoints(source.slice(start), GREP_SNIPPET_MAX_CHARS);
  return sliceCodePoints(mcpText(windowed), GREP_SNIPPET_MAX_CHARS);
}

/** FL11, FL12: handles `file_read`. */
export async function handleFileRead(
  ctx: McpToolContext,
  asker: Asker & { how: "token"; scope: Scope },
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  assertOnlyKeys(args, ["path", "id", "offset", "length"]);
  const target = parseTargetArgs(args, false);

  let offset = 0;
  if (args.offset !== undefined) {
    if (typeof args.offset !== "number" || !Number.isSafeInteger(args.offset) || args.offset < 0) {
      throw new JsonRpcError(-32602, "offset must be a non-negative integer");
    }
    offset = args.offset;
  }
  let maxLength = FILE_READ_MAX_LENGTH;
  if (args.length !== undefined) {
    if (
      typeof args.length !== "number" ||
      !Number.isInteger(args.length) ||
      args.length < 1 ||
      args.length > FILE_READ_MAX_LENGTH
    ) {
      throw new JsonRpcError(-32602, `length must be an integer between 1 and ${FILE_READ_MAX_LENGTH}`);
    }
    maxLength = args.length;
  }

  const found = await ctx.kernel.reading(async tx => {
    const bans = await loadFileMcpBans(tx);
    const atom = await resolveTargetAtom(tx, asker, target, bans);
    if (atom === null) return { ok: false as const, error: "atom.not_found" as const };
    const kind = await fileKindOf(tx, atom.type);
    if (kind === null) return { ok: false as const, error: "type.refused" as const };
    const displayPath = await displayPathOf(tx, asker, atom, bans);
    return { ok: true as const, atom, kind, displayPath };
  });

  if (!found.ok) {
    return toolDomainError(found.error);
  }

  const { atom, kind, displayPath } = found;
  const rawText = typeof atom.doc.text === "string" ? atom.doc.text : "";
  const size = typeof atom.doc.size === "number" ? atom.doc.size : Buffer.byteLength(rawText, "utf8");
  const sha256 =
    typeof atom.doc.sha256 === "string"
      ? atom.doc.sha256
      : new Bun.CryptoHasher("sha256").update(rawText, "utf8").digest("hex");
  const contentType =
    typeof atom.doc.content_type === "string" ? atom.doc.content_type : DEFAULT_CONTENT_TYPE_BY_KIND[kind];

  const win = sliceCodePointWindow(rawText, offset, maxLength);
  const derived = derivedFileFields(kind, atom.doc);
  const baseMeta: Record<string, unknown> = {
    name: mcpShown(atom.name),
    path: mcpShown(displayPath),
    content_type: mcpShown(contentType),
    ...derived,
  };

  let returnedLength = win.returnedLength;
  let truncated = win.truncatedByLength;
  let untrustedData: Record<string, unknown> = {
    ...baseMeta,
    text: mcpText(win.slice),
  };

  // MC9: enforce 128 KiB UTF-8 cap on serialized `untrusted_data` without splitting surrogate pairs.
  if (Buffer.byteLength(mcpJsonStringify(untrustedData), "utf8") > READ_LIMIT_BYTES) {
    let fittedMeta = baseMeta;
    const emptyCandidate = { ...fittedMeta, text: "" };
    if (Buffer.byteLength(mcpJsonStringify(emptyCandidate), "utf8") > READ_LIMIT_BYTES) {
      fittedMeta = fitUntrustedWithin(emptyCandidate, READ_LIMIT_BYTES).payload;
      delete fittedMeta.text;
      truncated = true;
    }

    let lo = 0;
    let hi = win.returnedLength;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const candidate = { ...fittedMeta, text: mcpText(sliceCodePoints(win.slice, mid)) };
      if (Buffer.byteLength(mcpJsonStringify(candidate), "utf8") <= READ_LIMIT_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    returnedLength = lo;
    truncated = offset + returnedLength < win.totalLength || truncated;
    untrustedData = { ...fittedMeta, text: mcpText(sliceCodePoints(win.slice, lo)) };
  }

  ctx.agentReads?.record(asker);
  return untrustedToolResult(
    {
      tool: "file_read",
      id: atom.id,
      type: atom.type,
      size,
      sha256,
      revision: atom.revision,
      offset,
      length: returnedLength,
      total_length: win.totalLength,
      truncated,
    },
    untrustedData,
  );
}

/** FL11, FL12: handles `file_write` inside a single `WriteTx` delegating to `createAtom`/`updateAtom`. */
export async function handleFileWrite(
  ctx: McpToolContext,
  asker: Asker & { how: "token"; scope: Scope },
  args: Record<string, unknown>,
  held: HoldContext | undefined,
  nowFn: () => number,
): Promise<McpToolResult> {
  assertOnlyKeys(args, ["path", "id", "text", "type", "content_type", "revision", "reason", "until"]);
  const target = parseTargetArgs(args, false);

  if (typeof args.text !== "string") {
    throw new JsonRpcError(-32602, "text must be a string");
  }
  const text = args.text;

  let requestedType: string | undefined;
  if (args.type !== undefined) {
    if (typeof args.type !== "string") {
      throw new JsonRpcError(-32602, "type must be a string");
    }
    if (!ALLOWED_FILE_TYPES.has(args.type)) {
      return toolDomainError("type.refused");
    }
    requestedType = args.type;
  }

  let requestedContentType: string | undefined;
  if (args.content_type !== undefined) {
    if (typeof args.content_type !== "string") {
      throw new JsonRpcError(-32602, "content_type must be a string");
    }
    requestedContentType = args.content_type;
  }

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

  const trail = { now: held?.now ?? nowFn(), limits: ctx.agentTrailLimits };

  const res = await ctx.kernel.transaction(async tx => {
    const bans = await loadFileMcpBans(tx);

    const doUpdate = async (existing: Atom) => {
      const existingKind = await fileKindOf(tx, existing.type);
      if (existingKind === null) {
        throw new AtomError("type.refused", "file_write only updates atom.file atoms");
      }
      const nextType = requestedType ?? existing.type;
      const nextDoc: JsonObject = { ...existing.doc };
      nextDoc.name = existing.name;
      nextDoc.type = nextType;
      nextDoc.text = text;
      nextDoc.encoding = "utf-8";
      delete nextDoc.size;
      delete nextDoc.sha256;
      delete nextDoc.fields;
      delete nextDoc.frontmatter_error;
      delete nextDoc.parse_error;
      if (requestedContentType !== undefined) {
        nextDoc.content_type = requestedContentType;
      } else if (typeof existing.doc.content_type === "string") {
        nextDoc.content_type = existing.doc.content_type;
      } else {
        delete nextDoc.content_type;
      }
      // Never modify `doc.system`, `config`, or `urn` via `file_write` (`FL12`).
      if (existing.system) nextDoc.system = true;
      else delete nextDoc.system;

      await refuseUpdate(tx, existing, nextDoc);
      const updated = await updateAtom(tx, asker, ctx.gateway, existing.id, { doc: nextDoc }, expecting, held, trail);
      if (isHeldNotice(updated)) return { kind: "held" as const, notice: updated };
      const kind = (await fileKindOf(tx, updated.type)) ?? "file";
      const displayPath = await displayPathOf(tx, asker, updated, bans);
      return { kind: "written" as const, atom: updated, fileKind: kind, created: false, displayPath };
    };

    if (target.kind === "id") {
      const existing = await readableForFileMcp(tx, asker, target.id, bans);
      if (existing === null) throw new AtomError("atom.not_found");
      return await doUpdate(existing);
    }

    // `target.kind === "path"` — resolve inside this same `WriteTx` (zero TOCTOU, `FL11`).
    if (target.kind !== "path") throw new AtomError("input.invalid");
    const { absolute, segments } = target.parsed;
    const leafName = segments[segments.length - 1]!;
    const parentSegments = segments.slice(0, -1);

    // Leading-`/` single-segment path (`/<rootName>`): can only update an existing readable root file, never create a root.
    if (absolute && parentSegments.length === 0) {
      const existing = await resolveAbsoluteRoot(tx, asker, leafName, bans);
      if (existing === null) throw new AtomError("atom.not_found");
      return await doUpdate(existing);
    }

    // Resolve parent folder inside this `WriteTx`.
    let parent: Atom | null;
    if (absolute) {
      const root = await resolveAbsoluteRoot(tx, asker, parentSegments[0]!, bans);
      parent = root === null ? null : await walkSegments(tx, asker, root, parentSegments.slice(1), bans);
    } else {
      const ownDir = await directoryOf(tx, asker.user);
      const start = ownDir === null ? null : await readableForFileMcp(tx, asker, ownDir.id, bans);
      parent = start === null ? null : await walkSegments(tx, asker, start, parentSegments, bans);
    }
    if (parent === null) throw new AtomError("atom.not_found");

    // Check leaf existence ONLY through `readableForFileMcp` so an unreadable/hidden sibling never becomes a `W3` oracle (`FL12`).
    const rawLeaf = await tx.child(parent.id, leafName);
    const existingLeaf = rawLeaf === null ? null : await readableForFileMcp(tx, asker, rawLeaf.id, bans);
    if (existingLeaf !== null) {
      return await doUpdate(existingLeaf);
    }

    // Missing OR unreadable hidden leaf: refuse `revision` with `atom.not_found` (never silently create or leak `atom.changed`).
    if (expecting !== undefined) {
      throw new AtomError("atom.not_found");
    }

    const createType = requestedType ?? inferFileType(leafName);
    const newDoc: JsonObject = {
      name: leafName,
      type: createType,
      text,
      encoding: "utf-8",
      ...(requestedContentType !== undefined ? { content_type: requestedContentType } : {}),
    };
    await refuseCreate(tx, parent, newDoc);
    const created = await createAtom(tx, asker, ctx.gateway, { parent_id: parent.id, doc: newDoc }, held, trail);
    if (isHeldNotice(created)) return { kind: "held" as const, notice: created };
    const kind = (await fileKindOf(tx, created.type)) ?? "file";
    const displayPath = await displayPathOf(tx, asker, created, bans);
    return { kind: "written" as const, atom: created, fileKind: kind, created: true, displayPath };
  }, askedBy(asker));

  if (res.kind === "held") {
    return untrustedToolResult({ tool: "file_write", status: "waiting", held_call: res.notice.held_call }, {});
  }

  const { atom, fileKind, created, displayPath } = res;
  const contentType =
    typeof atom.doc.content_type === "string" ? atom.doc.content_type : DEFAULT_CONTENT_TYPE_BY_KIND[fileKind];
  const rawUntrusted: Record<string, unknown> = {
    name: mcpShown(atom.name),
    path: mcpShown(displayPath),
    content_type: mcpShown(contentType),
    ...derivedFileFields(fileKind, atom.doc),
  };
  const { payload: untrustedData } = fitUntrustedWithin(rawUntrusted, READ_LIMIT_BYTES);

  return untrustedToolResult(
    {
      tool: "file_write",
      id: atom.id,
      type: atom.type,
      size: atom.doc.size as number,
      sha256: atom.doc.sha256 as string,
      revision: atom.revision,
      created,
    },
    untrustedData,
  );
}

/** FL11, FL12: handles `tree`. */
export async function handleTree(
  ctx: McpToolContext,
  asker: Asker & { how: "token"; scope: Scope },
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  assertOnlyKeys(args, ["path", "id", "depth", "limit"]);
  const target = parseTargetArgs(args, true);

  let depth = TREE_DEFAULT_DEPTH;
  if (args.depth !== undefined) {
    if (typeof args.depth !== "number" || !Number.isInteger(args.depth) || args.depth < 1 || args.depth > TREE_MAX_DEPTH) {
      throw new JsonRpcError(-32602, `depth must be an integer between 1 and ${TREE_MAX_DEPTH}`);
    }
    depth = args.depth;
  }

  let limit = TREE_DEFAULT_LIMIT;
  if (args.limit !== undefined) {
    if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > TREE_MAX_LIMIT) {
      throw new JsonRpcError(-32602, `limit must be an integer between 1 and ${TREE_MAX_LIMIT}`);
    }
    limit = args.limit;
  }

  const result = await ctx.kernel.reading(async tx => {
    const bans = await loadFileMcpBans(tx);
    const root = await resolveTargetAtom(tx, asker, target, bans);
    if (root === null) return { error: "atom.not_found" as const };
    if (!(await may(tx, asker, "atom.list", root.id))) {
      return {
        error: "permission.denied" as const,
        permission: root.system ? "system.list" : "atom.list",
      };
    }

    const rootDisplayPath = await displayPathOf(tx, asker, root, bans);
    const scan = await tx.scanPlacesAs(asker.user, root.id, {
      permission: "atom.list",
      alsoPermission: "atom.get",
      order: "breadth",
      maxDepth: depth,
      limit,
      maxVisited: TREE_MAX_VISITED,
      excluding: [...bans.subtreeIds],
      allow: place =>
        scopeAllowsPlace(asker.scope, place, "atom.list") && scopeAllowsPlace(asker.scope, place, "atom.get"),
      probeChildren: true,
    });

    const pathById = new Map<Id, string>([[root.id, rootDisplayPath]]);
    const nodes: Array<{ id: Id; name: string; type: string; path: string; has_children: boolean }> = [];
    for (const place of scan.places) {
      const parentPath = pathById.get(place.parent_id!) ?? "";
      const nodePath = parentPath === "" ? place.name : `${parentPath}/${place.name}`;
      pathById.set(place.id, nodePath);
      nodes.push({
        id: place.id,
        name: mcpShown(place.name),
        type: mcpShown(place.type),
        path: mcpShown(nodePath),
        has_children: scan.hasChildren.has(place.id),
      });
    }

    return { rootId: root.id, nodes, truncated: scan.truncated };
  });

  if ("error" in result) {
    return result.error === "permission.denied"
      ? toolDomainError("permission.denied", { permission: result.permission })
      : toolDomainError("atom.not_found");
  }

  // MC9: cap serialized `untrusted_data` at 64 KiB (`LIST_LIMIT_BYTES`).
  let kept = result.nodes;
  let byteTruncated = false;
  if (Buffer.byteLength(mcpJsonStringify({ nodes: kept }), "utf8") > LIST_LIMIT_BYTES) {
    let lo = 0;
    let hi = kept.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Buffer.byteLength(mcpJsonStringify({ nodes: kept.slice(0, mid) }), "utf8") <= LIST_LIMIT_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    kept = kept.slice(0, lo);
    byteTruncated = true;
  }

  ctx.agentReads?.record(asker);
  return untrustedToolResult(
    {
      tool: "tree",
      root_id: result.rootId,
      depth,
      count: kept.length,
      truncated: result.truncated || byteTruncated,
    },
    { nodes: kept },
  );
}

/** FL11, FL12: handles `grep` (fixed literal substring search with 3 simultaneous caps + SR11/MC10 rate limits). */
export async function handleGrep(
  ctx: McpToolContext,
  asker: Asker & { how: "token"; scope: Scope },
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  assertOnlyKeys(args, ["pattern", "path", "id", "case_sensitive", "limit"]);
  if (typeof args.pattern !== "string") {
    throw new JsonRpcError(-32602, "pattern must be a string");
  }
  const pattern = args.pattern;
  const patternLen = [...pattern].length;
  if (patternLen < 1 || patternLen > GREP_PATTERN_MAX || !pattern.isWellFormed() || GREP_CONTROL_CHARS.test(pattern)) {
    return toolDomainError("input.invalid");
  }

  const target = parseTargetArgs(args, true);

  let caseSensitive = false;
  if (args.case_sensitive !== undefined) {
    if (typeof args.case_sensitive !== "boolean") {
      throw new JsonRpcError(-32602, "case_sensitive must be a boolean");
    }
    caseSensitive = args.case_sensitive;
  }

  let limit = GREP_DEFAULT_LIMIT;
  if (args.limit !== undefined) {
    if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > GREP_MAX_LIMIT) {
      throw new JsonRpcError(-32602, `limit must be an integer between 1 and ${GREP_MAX_LIMIT}`);
    }
    limit = args.limit;
  }

  // SR11 + MC10: count `grep` against the shared 10/s per-user search rate limit (in addition to /mcp's 120/min limit).
  ctx.searchRate.take(asker.user);

  const needle = caseSensitive ? pattern : pattern.toLowerCase();

  const result = await ctx.kernel.reading(async tx => {
    const bans = await loadFileMcpBans(tx);
    const root = await resolveTargetAtom(tx, asker, target, bans);
    if (root === null) return { error: "atom.not_found" as const };
    if (!(await may(tx, asker, "atom.list", root.id))) {
      return {
        error: "permission.denied" as const,
        permission: root.system ? "system.list" : "atom.list",
      };
    }

    const kindCache = new Map<string, FileKind | null>();
    const isFileType = async (typeName: string): Promise<boolean> => {
      let cached = kindCache.get(typeName);
      if (cached === undefined) {
        cached = await fileKindOf(tx, typeName);
        kindCache.set(typeName, cached);
      }
      return cached !== null;
    };

    const rootDisplayPath = await displayPathOf(tx, asker, root, bans);
    const rootIsFile = await isFileType(root.type);

    const scan = await tx.scanPlacesAs(asker.user, root.id, {
      permission: "atom.list",
      alsoPermission: "atom.get",
      order: "path",
      limit: GREP_MAX_VISITED,
      maxVisited: rootIsFile ? GREP_MAX_VISITED - 1 : GREP_MAX_VISITED,
      excluding: [...bans.subtreeIds],
      allow: place =>
        scopeAllowsPlace(asker.scope, place, "atom.list") && scopeAllowsPlace(asker.scope, place, "atom.get"),
    });

    const pathById = new Map<Id, string>([[root.id, rootDisplayPath]]);
    const candidateFiles: Array<{ id: Id; path: string; atom?: Atom }> = [];
    if (rootIsFile) {
      candidateFiles.push({ id: root.id, path: rootDisplayPath, atom: root });
    }
    for (const place of scan.places) {
      const parentPath = pathById.get(place.parent_id!) ?? "";
      const nodePath = parentPath === "" ? place.name : `${parentPath}/${place.name}`;
      pathById.set(place.id, nodePath);
      if (await isFileType(place.type)) {
        candidateFiles.push({ id: place.id, path: nodePath });
      }
    }

    let truncated = scan.truncated;
    if (candidateFiles.length > GREP_MAX_FILES) {
      candidateFiles.length = GREP_MAX_FILES;
      truncated = true;
    }

    const matches: Array<{ id: Id; path: string; name: string; line: number; snippet: string }> = [];
    let inspectedBytes = 0;
    let stopAll = false;

    const scanAtomText = (atom: Atom, displayPath: string): void => {
      const text = typeof atom.doc.text === "string" ? atom.doc.text : "";
      const bytes = Buffer.byteLength(text, "utf8");
      if (inspectedBytes + bytes > GREP_MAX_BYTES) {
        truncated = true;
        stopAll = true;
        return;
      }
      inspectedBytes += bytes;
      if (text.length === 0) return;

      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        let line = lines[i]!;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        const hay = caseSensitive ? line : line.toLowerCase();
        const idx = hay.indexOf(needle);
        if (idx === -1) continue;
        if (matches.length >= limit) {
          truncated = true;
          stopAll = true;
          return;
        }
        matches.push({
          id: atom.id,
          path: mcpShown(displayPath),
          name: mcpShown(atom.name),
          line: i + 1,
          snippet: buildGrepSnippet(line, idx, needle.length, hay.length === line.length),
        });
      }
    };

    // Process pre-loaded root file first (if any), then fetch remaining candidates in batched chunks (`ST9`).
    let idx = 0;
    if (candidateFiles.length > 0 && candidateFiles[0]!.atom !== undefined) {
      scanAtomText(candidateFiles[0]!.atom, candidateFiles[0]!.path);
      idx = 1;
    }

    while (!stopAll && idx < candidateFiles.length) {
      const chunk = candidateFiles.slice(idx, idx + GREP_GET_BATCH);
      idx += chunk.length;
      const atoms = await tx.getMany(chunk.map(c => c.id));
      const byId = new Map(atoms.map(a => [a.id, a]));
      for (const item of chunk) {
        const atom = byId.get(item.id);
        if (atom === undefined) continue;
        scanAtomText(atom, item.path);
        if (stopAll) break;
      }
    }

    return { rootId: root.id, matches, truncated };
  });

  if ("error" in result) {
    return result.error === "permission.denied"
      ? toolDomainError("permission.denied", { permission: result.permission })
      : toolDomainError("atom.not_found");
  }

  // MC9: cap serialized `untrusted_data` at 64 KiB (`LIST_LIMIT_BYTES`).
  let kept = result.matches;
  let byteTruncated = false;
  if (Buffer.byteLength(mcpJsonStringify({ matches: kept }), "utf8") > LIST_LIMIT_BYTES) {
    let lo = 0;
    let hi = kept.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Buffer.byteLength(mcpJsonStringify({ matches: kept.slice(0, mid) }), "utf8") <= LIST_LIMIT_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    kept = kept.slice(0, lo);
    byteTruncated = true;
  }

  ctx.agentReads?.record(asker);
  return untrustedToolResult(
    {
      tool: "grep",
      root_id: result.rootId,
      count: kept.length,
      truncated: result.truncated || byteTruncated,
    },
    { matches: kept },
  );
}

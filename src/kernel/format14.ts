// #297 (Format 14): shared constants, types, and SQL constants for drafts, opened, Bin, Copy, and light lists.

import { AtomError, type Asked, type Id, type JsonObject } from "../../contract/model";

/** Maximum atoms and total doc+config UTF-8 bytes allowed in a single move-to-Bin operation. */
export const BIN_MAX_ATOMS = 5_000;
export const BIN_MAX_BYTES = 32 * 1024 * 1024;

/** Maximum Bin entries and total bytes kept per owner (for 30 days). */
export const BIN_OWNER_MAX_ENTRIES = 10_000;
export const BIN_OWNER_MAX_BYTES = 256 * 1024 * 1024;
export const BIN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Window during which the person who deleted an entry may Undo it into its exact original place. */
export const BIN_UNDO_MS = 10 * 60 * 1000;

/** Maximum `bin_atom` rows and bytes removed in a single expired-Bin purge or Empty-Bin step. */
export const BIN_PURGE_MAX_ATOMS = 5_000;
export const BIN_PURGE_MAX_BYTES = 32 * 1024 * 1024;

/** Maximum atoms and total doc+config UTF-8 bytes allowed in a single Copy operation. */
export const COPY_MAX_ATOMS = 1_000;
export const COPY_MAX_BYTES = 16 * 1024 * 1024;

/** Draft bounds: at most 1 MiB text each, at most 50 drafts per user (51st refused `draft.full`). */
export const DRAFT_MAX_BYTES = 1024 * 1024;
export const DRAFT_MAX_PER_USER = 50;
export const DRAFT_BASE_MAX_BYTES = 128;

/** GR1 (Format 17): extracts string `doc.text` from serialized atom JSON, or `null` if absent/non-string. */
export function docTextOf(docJson: string): string | null {
  try {
    const parsed = JSON.parse(docJson) as { text?: unknown };
    return typeof parsed?.text === "string" ? parsed.text : null;
  } catch {
    return null;
  }
}

/** Validates optional `draft.base` (file text `sha256`, or `null` for types without one). */
export function validateDraftBase(base: unknown): string | null {
  if (base === null) return null;
  if (
    typeof base !== "string" ||
    base.length === 0 ||
    base.includes("\u0000") ||
    !base.isWellFormed() ||
    Buffer.byteLength(base, "utf8") > DRAFT_BASE_MAX_BYTES
  ) {
    throw new AtomError("input.invalid", "base");
  }
  return base;
}

/** Opened bounds: keep last 50 recently opened atoms per user, at most one write per minute per atom. */
export const OPENED_MAX_PER_USER = 50;
export const OPENED_THROTTLE_MS = 60_000;

/** Maximum former-share records returned in a Restore response. */
export const FORMER_SHARES_MAX = 1_000;

/**
 * #297: SQL statements for `childrenAsLight` — MUST NEVER select `doc` or `config` from `atom`.
 * Exported so tests assert the exact query statement in addition to the response shape.
 */
export const LIGHT_ATOM_SQL_SQLITE =
  "select id, parent_id, path, name, type, system, urn, updated_at, updated_by, updated_via from atom where id in (select value from json_each(?))";
export const LIGHT_ATOM_SQL_PG =
  "SELECT id, parent_id, path, name, type, system, urn, updated_at, updated_by, updated_via FROM atom WHERE id = ANY($1::text[])";

/** #297: lightweight atom metadata returned by `childrenAsLight` without reading `doc` or `config`. */
export interface LightAtom {
  id: Id;
  parent_id: Id | null;
  path: Id[];
  name: string;
  type: string;
  system: boolean;
  urn: string | null;
  updated_at: string;
  updated_by: Id | null;
  updated_via?: Id;
}

/** #297: paged result of `childrenAsLight`. */
export interface LightPageAs {
  atoms: LightAtom[];
  next: string | null;
  held?: boolean[];
}

export interface DraftEntry {
  userId: Id;
  atomId: Id;
  app: string;
  revision: number;
  base: string | null;
  text: string;
  at: number;
}

export interface DraftMeta {
  userId: Id;
  atomId: Id;
  app: string;
  revision: number;
  base: string | null;
  size: number;
  at: number;
}

export interface OpenedEntry {
  userId: Id;
  atomId: Id;
  at: number;
}

export interface BinEntry {
  id: Id;
  ownerId: Id | null;
  wasOwner: Id | null;
  by: Id | null;
  byVia: Id | null;
  byAllowedBy: Id | null;
  fromParent: Id | null;
  name: string;
  rootId: Id;
  rootType: string;
  at: number;
  atoms: number;
  bytes: number;
  shareCount: number;
}

export interface BinAtomRow {
  id: Id;
  parent_id: Id | null;
  path: string;
  name: string;
  type: string;
  system: boolean;
  doc: string;
  config: string | null;
  urn: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: Id | null;
  updated_by: Id | null;
  created_via: Id | null;
  updated_via: Id | null;
  /** GR1 (Format 17): user who last wrote `doc.text` (internal only; `""` for system writer, `null` for no text or pre-format-17). */
  text_by: Id | null;
  /** GR1 (Format 17): agent that last wrote `doc.text` (internal only; `null` when not written by an agent). */
  text_via: Id | null;
}

export interface BinGrantRow {
  atomId: Id;
  kind: "list" | "user" | "group";
  principalId: string;
  roleId: string;
}

export interface SubtreeBinStats {
  atoms: number;
  bytes: number;
  exceeded: boolean;
  hasSystem: boolean;
  hasUserDir: boolean;
  types: string[];
  urns: string[];
}

export interface BinLimits {
  maxEntries?: number;
  maxBytes?: number;
}

export interface BinPurgeLimits {
  maxAtoms?: number;
  maxBytes?: number;
}

export interface BinPurgeResult {
  purgedEntries: number;
  purgedAtoms: number;
  purgedBytes: number;
  more: boolean;
}

export interface MoveToBinInput {
  atomId: Id;
  binId: Id;
  ownerId: Id | null;
  by: Id | null;
  byVia: Id | null;
  byAllowedBy: Id | null;
  fromParent: Id | null;
  name: string;
  rootId: Id;
  rootType: string;
  at: number;
  atoms: number;
  bytes: number;
  grants: readonly BinGrantRow[];
  shareCount: number;
  asked?: Asked;
  limits?: BinLimits;
}

export interface BulkAtomInsert {
  id: Id;
  parent_id: Id | null;
  path: string;
  name: string;
  type: string;
  system: boolean;
  doc: JsonObject;
  docText: string;
  config: JsonObject | null;
  configText: string | null;
  urn: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: Id | null;
  updated_by: Id | null;
  created_via: Id | null;
  updated_via: Id | null;
  /** GR1 (Format 17): user who last wrote `doc.text` (internal only; `""` for system writer, `null` for no text or pre-format-17). */
  text_by: Id | null;
  /** GR1 (Format 17): agent that last wrote `doc.text` (internal only; `null` when not written by an agent). */
  text_via: Id | null;
}

export interface BulkGrantInsert {
  kind: "user" | "group";
  principalId: Id;
  roleId: Id;
}

export interface BulkGrantListInsert {
  atomId: Id;
  grants: readonly BulkGrantInsert[];
}

export interface BulkSubtreeInsertInput {
  atoms: readonly BulkAtomInsert[];
  grants: readonly BulkGrantListInsert[];
  rootId: Id;
  by?: Asked;
  /** When set (Undo / Restore), checks `bin.id_taken` and deletes this Bin entry atomically in the same tx. */
  deleteBinId?: Id;
}

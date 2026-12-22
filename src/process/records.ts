// PT1: in-memory process records for every root process Atom starts (live + FIFO ring buffer of
// the last 100 ended processes). Never exposes OS PIDs, `p_uniqueid`, host filesystem paths, or
// command arguments outside Atom.

import type { Id } from "../../contract/model";
import { sanitizeProcessName } from "./linux-reaper";

/** PT1: number of ended process records retained in memory (FIFO ring buffer). */
export const MAX_ENDED_RECORDS = 100;
/** PT1: maximum deduplicated sanitized program basenames stored per process record. */
export const MAX_RECORD_NAMES = 64;
const MAX_FIRST_ID_BYTES = 128;

// Control / BiDi characters matching `linux-reaper.ts` `UNSAFE_NAME_RE`.
const HAS_UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
export const PROCESS_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ProcessKind = "flow" | "service";

export type ProcessEndReason =
  | "idle"
  | "revoked"
  | "evicted"
  | "timeout"
  | "self"
  | "unloadable"
  | "stopping"
  /** Reserved for Part 3 (PT7: ended by an administrator). */
  | "person"
  /** Reserved for Part 4 (PT5: memory/process limit exceeded). */
  | "limit";

export interface ProcessFirstAsker {
  kind: "address" | "trigger" | "run";
  /** Opaque identifier (never request/trigger payload). */
  id: string;
}

export interface ProcessSource {
  entry: Id;
  version: string;
  /** Administrator user id who last wrote the version's `runs` mark (omitted in `avioos runner`, CL11). */
  allowedBy?: Id;
}

/**
 * PT1: read-only in-memory record of one root process started by Atom.
 * Strictly omits OS PIDs, `p_uniqueid`, host filesystem paths, and command arguments.
 */
export interface ProcessRecord {
  readonly id: string;
  readonly kind: ProcessKind;
  readonly sources: readonly ProcessSource[];
  /** Archive-relative file path (never a host filesystem path). */
  readonly file: string;
  readonly first: ProcessFirstAsker;
  readonly started: number;
  readonly descendants: {
    readonly count: number;
    readonly names: readonly string[];
  };
  /** PT7: live tree physical/proportional resident memory in bytes (null while unsampled or once ended). */
  readonly memoryBytes: number | null;
  readonly ended?: number;
  readonly why?: ProcessEndReason;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly endedBy?: Id;
  readonly stray?: number;
}

export interface StartRecordInput {
  /** PT7: optional pre-assigned UUID id (shared from `"loading"` through `"ready"`, `"ending"`, and `"ended"`). */
  id?: string;
  kind: ProcessKind;
  sources: ProcessSource[];
  file: string;
  first: ProcessFirstAsker;
  started: number;
}

export interface EndRecordInput {
  ended: number;
  why: ProcessEndReason;
  exitCode?: number | null;
  signal?: string | null;
  endedBy?: Id;
  stray?: number;
}

export interface ProcessLedger {
  /** Creates a live record with an opaque UUID (never derived from an OS PID) and returns its id. */
  start(input: StartRecordInput): string;
  /** Records an additional `(entry, version, allowedBy?)` served by a shared flow process. */
  addSource(id: string, source: ProcessSource): void;
  /** Updates live descendant count and deduplicated sanitized program basenames (<= 64 entries). */
  updateDescendants(id: string, count: number, rawNames: Iterable<string>): void;
  /** PT7: updates live tree resident memory in bytes (cleared to `null` once ended). */
  updateMemory(id: string, bytes: number | null): void;
  /** Moves an active record to the 100-entry FIFO ended ring buffer (idempotent if already ended). */
  end(id: string, info: EndRecordInput): void;
  /** Read-only clones of all currently running records. */
  active(): ProcessRecord[];
  /** Read-only clones of up to the last 100 ended records (oldest first). */
  ended(): ProcessRecord[];
  /** Looks up one active or recently ended record by its opaque id. */
  get(id: string): ProcessRecord | undefined;
}

interface MutableRecord {
  id: string;
  kind: ProcessKind;
  sources: Map<string, ProcessSource>;
  file: string;
  first: ProcessFirstAsker;
  started: number;
  descendantCount: number;
  descendantNames: string[];
  memoryBytes: number | null;
  ended?: number;
  why?: ProcessEndReason;
  exitCode?: number | null;
  signal?: string | null;
  endedBy?: Id;
  stray?: number;
}

function sourceKey(source: ProcessSource): string {
  return `${source.entry}\0${source.version}`;
}

function cloneSource(s: ProcessSource): ProcessSource {
  return s.allowedBy !== undefined
    ? { entry: s.entry, version: s.version, allowedBy: s.allowedBy }
    : { entry: s.entry, version: s.version };
}

function clampNonNegInt(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

function truncateUtf8(s: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

/**
 * PT1: returns true strictly for an archive-relative path (never an absolute host path,
 * Windows drive path, parent traversal `..`, backslash path, or control-character string).
 */
export function isArchiveRelativeFile(file: string): boolean {
  if (
    typeof file !== "string" ||
    file.length === 0 ||
    file.startsWith("/") ||
    file.startsWith("\\") ||
    file.includes("\\") ||
    WINDOWS_DRIVE_RE.test(file) ||
    HAS_UNSAFE_TEXT_RE.test(file)
  ) {
    return false;
  }
  const parts = file.split("/");
  return !parts.some(p => p === "" || p === "." || p === "..");
}

/**
 * PT1: validates that `file` is strictly an archive-relative path, throwing otherwise.
 */
export function assertArchiveRelativeFile(file: string): string {
  if (!isArchiveRelativeFile(file)) {
    throw new Error("PT1: process record file must be an archive-relative path");
  }
  return file;
}

function sanitizeOpaqueId(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const cleaned = truncateUtf8(raw.replace(UNSAFE_TEXT_RE, "").trim(), MAX_FIRST_ID_BYTES).trim();
  return cleaned.length > 0 ? cleaned : "unknown";
}

/**
 * PT1: sanitizes a single process name into a basename-only label (stripping any host path
 * prefix before `/` or `\`, rejecting `.`/`..`/empty, removing control & BiDi chars, and capping
 * at 64 UTF-8 bytes without splitting multi-byte code points).
 */
export function sanitizeProgramBasename(raw: string): string {
  const cleaned = raw.replace(UNSAFE_TEXT_RE, "").trim();
  if (cleaned.length === 0) return "unknown";
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).trim();
  if (base.length === 0 || base === "." || base === "..") return "unknown";
  return sanitizeProcessName(base);
}

/** PT1: deduplicates and sanitizes program basenames, capping at `MAX_RECORD_NAMES` (64). */
export function sanitizeDescendantNames(rawNames: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const raw of rawNames) {
    if (seen.size >= MAX_RECORD_NAMES) break;
    seen.add(sanitizeProgramBasename(raw));
  }
  return [...seen];
}

function snapshotRecord(r: MutableRecord): ProcessRecord {
  return {
    id: r.id,
    kind: r.kind,
    sources: [...r.sources.values()].map(cloneSource),
    file: r.file,
    first: { kind: r.first.kind, id: r.first.id },
    started: r.started,
    descendants: {
      count: r.descendantCount,
      names: [...r.descendantNames],
    },
    memoryBytes: r.memoryBytes,
    ...(r.ended !== undefined ? { ended: r.ended } : {}),
    ...(r.why !== undefined ? { why: r.why } : {}),
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
    ...(r.signal !== undefined ? { signal: r.signal } : {}),
    ...(r.endedBy !== undefined ? { endedBy: r.endedBy } : {}),
    ...(r.stray !== undefined ? { stray: r.stray } : {}),
  };
}

export function openProcessLedger(maxEnded = MAX_ENDED_RECORDS): ProcessLedger {
  const limit = Number.isFinite(maxEnded) ? Math.max(1, Math.floor(maxEnded)) : MAX_ENDED_RECORDS;
  const live = new Map<string, MutableRecord>();
  const finished: MutableRecord[] = [];
  const finishedById = new Map<string, MutableRecord>();

  return {
    start(input) {
      const file = assertArchiveRelativeFile(input.file);
      const id =
        input.id !== undefined && PROCESS_UUID_RE.test(input.id) && !live.has(input.id) && !finishedById.has(input.id)
          ? input.id
          : crypto.randomUUID();
      const sources = new Map<string, ProcessSource>();
      for (const s of input.sources) sources.set(sourceKey(s), cloneSource(s));
      live.set(id, {
        id,
        kind: input.kind,
        sources,
        file,
        first: { kind: input.first.kind, id: sanitizeOpaqueId(input.first.id) },
        started: input.started,
        descendantCount: 0,
        descendantNames: [],
        memoryBytes: null,
      });
      return id;
    },

    addSource(id, source) {
      const rec = live.get(id);
      if (rec === undefined) return;
      const key = sourceKey(source);
      const existing = rec.sources.get(key);
      if (existing !== undefined && source.allowedBy === undefined && existing.allowedBy !== undefined) {
        rec.sources.set(key, { entry: source.entry, version: source.version, allowedBy: existing.allowedBy });
      } else {
        rec.sources.set(key, cloneSource(source));
      }
    },

    updateDescendants(id, count, rawNames) {
      const rec = live.get(id);
      if (rec === undefined) return;
      rec.descendantCount = clampNonNegInt(count);
      rec.descendantNames = sanitizeDescendantNames(rawNames);
    },

    updateMemory(id, bytes) {
      const rec = live.get(id);
      if (rec === undefined) return;
      rec.memoryBytes = bytes !== null && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
    },

    end(id, info) {
      const rec = live.get(id);
      if (rec === undefined) return;
      live.delete(id);
      rec.memoryBytes = null;
      rec.ended = info.ended;
      rec.why = info.why;
      if (info.why === "self") {
        if (info.exitCode !== undefined) rec.exitCode = info.exitCode;
        if (info.signal !== undefined) rec.signal = info.signal;
      }
      if (info.why === "person" && info.endedBy !== undefined) {
        rec.endedBy = info.endedBy;
      }
      if (info.stray !== undefined) {
        rec.stray = clampNonNegInt(info.stray);
      }
      finished.push(rec);
      finishedById.set(id, rec);
      while (finished.length > limit) {
        const evicted = finished.shift();
        if (evicted !== undefined) finishedById.delete(evicted.id);
      }
    },

    active() {
      return [...live.values()].map(snapshotRecord);
    },

    ended() {
      return finished.map(snapshotRecord);
    },

    get(id) {
      const rec = live.get(id) ?? finishedById.get(id);
      return rec !== undefined ? snapshotRecord(rec) : undefined;
    },
  };
}

// SM6, SM7, SM8b, SM9, SM10, SM12: shared constants, types, validation, model-state serialization,
// and RAM budget helpers for Format 19 (`atom_vec`, `vec_state`, `vec_queue`, `store['vec_*']`).

import { existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import type { Id, JsonObject } from "../../contract/model";
import type { PassageKind } from "./passages";
import type { SearchPath } from "./text";

/** SM10: maximum rows read per keyset first-load slice on SQLite (`< 10 ms` target). */
export const VEC_SQLITE_SLICE_LIMIT = 2_000;

/** SM10: maximum rows read per keyset first-load slice on PostgreSQL (outside `STORE_WRITE_LOCK`). */
export const VEC_PG_SLICE_LIMIT = 5_000;

/** SM9, SM12: maximum old-generation rows deleted per bounded background drain transaction. */
export const VEC_DRAIN_LIMIT = 2_000;

/** SM8b: maximum atoms scanned per bounded backfill queue-filling transaction. */
export const VEC_BACKFILL_BATCH = 500;

/** SM8b: default quiet time before a queued atom is claimed for embedding. */
export const VEC_QUIET_MS = 5_000;

/** SM8b: claim lease pushed ahead on `vec_queue.retry_at` so dead replicas release work automatically. */
export const VEC_CLAIM_LEASE_MS = 60_000;

/** SM9: parked unreadable notes stay in `vec_queue` with `retry_at` pushed 24 h ahead (reset on next save). */
export const VEC_PARK_MS = 24 * 60 * 60 * 1_000;

/** Threshold separating parked notes (`24 h`) from normal claim leases / backoff (`<= 60 s`). */
export const VEC_PARK_THRESHOLD_MS = 60 * 60 * 1_000;

/** SM10: default RAM cap floor (`64 MiB`), ceiling (`2 GiB`), fraction (`25%`), and warning threshold (`80%`). */
export const VEC_RAM_CAP_MIN_BYTES = 64 * 1024 * 1024;
export const VEC_RAM_CAP_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const VEC_RAM_CAP_FRACTION = 0.25;
export const VEC_RAM_NEARLY_FULL_RATIO = 0.8;

/** Cgroup limit sentinel threshold (>= 1 PiB means "unlimited" on Linux cgroup v1/v2). */
const CGROUP_UNLIMITED_BYTES = 2 ** 50;

/** Maximum `chunk_no` stored in `atom_vec` (`Uint16` slot in `VectorIndex`). */
export const VEC_CHUNK_NO_MAX = 0xffff;

/** Minimum byte length of packed `Int8 + Float32 scale` vector (`dim >= 1` => `>= 5` bytes). */
export const VEC_MIN_BYTES = 5;

/** Required SHA-256 byte length for `content_hash` and `input_hash`. */
export const VEC_HASH_BYTES = 32;

/** SM13: prefix on `store['vec_fill_after']` signaling a same-`gen` recheck backfill (drops legacy `fields` rows and updates changed inputs via `input_hash` reuse). */
export const VEC_FILL_RECHECK_PREFIX = "recheck:";

/** `store` table keys owned by Format 19 (`SM8b`, `SM9`, `SM10`, `SM11`, `SM12`). */
export const VEC_STORE_KEYS = {
  gen: "vec_gen",
  seq: "vec_seq",
  floor: "vec_floor",
  model: "vec_model",
  fillAfter: "vec_fill_after",
  endpoint: "vec_endpoint",
  audit: "vec_audit",
} as const;

/** SM11: maximum durable metadata-only audit entries kept in `store['vec_audit']`. */
export const VEC_AUDIT_MAX = 100;

/** Optional atomic side writes committed in the same transaction as `vecSetModel`. */
export interface VecSetModelOptions {
  /** Non-secret endpoint JSON written to `store['vec_endpoint']`; `null` deletes it; `undefined` leaves it untouched. */
  readonly endpoint?: string | null;
  /** Metadata-only audit entry appended to `store['vec_audit']` (never keys or text). */
  readonly auditEntry?: JsonObject | null;
  /** Optional CAS guard: refuse commit (`409 meaning.busy`) if current `store['vec_gen']` differs. */
  readonly expectedGen?: number;
}

/** Non-secret meaning configuration and durable audit log read from `store`. */
export interface VecMeaningConfig {
  readonly endpoint: string | null;
  readonly audit: readonly JsonObject[];
}

/** SM9: serialized value stored in `store['vec_model']` (never contains API keys or text). */
export interface VecModelState {
  readonly model_id: string;
  readonly dim: number;
  readonly quant: "int8";
  readonly prefix_id: string;
  readonly digest: string | null;
  readonly probe_vec: readonly number[];
  readonly sure_high: number | null;
  readonly sure_mid: number | null;
  readonly sure_margin_floor?: number | null;
  readonly sure_margin_gap?: number | null;
  readonly door_mid?: number | null;
  readonly door_spread?: number | null;
  readonly calibrated: boolean;
}

/** Snapshot of Format 19 `store['vec_*']` metadata (`fillAfter === null` means finished; `""` means normal start; `"recheck:"` means same-`gen` recheck start). */
export interface VecConfigState {
  readonly gen: number;
  readonly seq: number;
  readonly floor: number;
  readonly model: VecModelState | null;
  readonly fillAfter: string | null;
}

/** Input row for `Kernel.vecWriteAtom` (derived from `cutPassages` + embedder output). */
export interface VecRowInput {
  readonly chunkNo: number;
  readonly kind: PassageKind;
  readonly pathKey: string;
  readonly startU16: number;
  readonly endU16: number;
  readonly headingU16: number;
  readonly vec: Uint8Array;
  readonly contentHash: Uint8Array;
  readonly inputHash: Uint8Array;
}

/** Persisted row returned from `atom_vec` (`vecReadSlice`, `vecReadAtomRows`). */
export interface VecRowRecord extends VecRowInput {
  readonly atomId: Id;
  readonly gen: number;
}

/** Lean row returned from `vecReadSlice` for first load (SM10: omits hashes/offsets/path_key). */
export interface VecLoadRow {
  readonly atomId: Id;
  readonly chunkNo: number;
  readonly kind: PassageKind;
  readonly vec: Uint8Array;
}

/** Persisted row returned from `vec_state` (`vecReadStateSince`). */
export interface VecStateRow {
  readonly atomId: Id;
  readonly seq: number;
  readonly gen: number;
  readonly rows: number;
}

/** Claimed row returned from `vec_queue` (`vecClaimQueue`). */
export interface VecQueueItem {
  readonly atomId: Id;
  readonly updatedAt: number;
  readonly token: string;
  readonly attempts: number;
  readonly retryAt: number;
}

/** Queue counts returned by `vecQueueCounts` (read only when Settings looks, rate-limited). */
export interface VecQueueCounts {
  /** Active non-parked rows waiting to be embedded (retry_at <= nowMs + parkThresholdMs). */
  readonly pending: number;
  /** Notes parked after repeated refusals (retry_at > nowMs + parkThresholdMs). */
  readonly parked: number;
  /** Active non-parked queued atoms not yet indexed in `vec_state` for the current `gen` (`rows > 0`). */
  readonly unindexed: number;
}

/** Eligible atom snapshot returned by `vecReadEligible` before any text leaves the kernel. */
export interface VecEligibleAtom {
  readonly id: Id;
  readonly name: string;
  readonly type: string;
  readonly urn: string | null;
  readonly doc: JsonObject;
  readonly paths: readonly SearchPath[];
}

/** Result of `vecReadEligible`: carries live `gen` and `enabled` from the same read so off on another replica stops sends. */
export interface VecEligibleResult {
  readonly gen: number;
  readonly enabled: boolean;
  readonly atoms: Map<Id, VecEligibleAtom>;
}

export interface VecWriteAtomInput {
  readonly atomId: Id;
  readonly gen: number;
  /** Required `vec_queue` claim token so a backfill write can never clobber a newer fresh save. */
  readonly token: string;
  readonly rows: readonly VecRowInput[];
}

export type VecWriteAtomResult =
  | {
      readonly ok: true;
      readonly seq: number | null;
      readonly written: number;
      readonly deleted: number;
      readonly rows: number;
    }
  | {
      readonly ok: false;
      readonly reason: "off" | "gen_mismatch" | "stale_token" | "ineligible" | "dim_mismatch";
    };

export interface VecBackfillResult {
  readonly enqueued: number;
  readonly scanned: number;
  readonly done: boolean;
  readonly cursor: string | null;
}

export interface VecSliceCursor {
  readonly atomId: Id;
  readonly chunkNo: number;
}

export interface VecSlicePage {
  readonly rows: VecLoadRow[];
  readonly next: VecSliceCursor | null;
  readonly more: boolean;
}

/** Constant-time-style byte equality check for `Uint8Array` hashes and packed vectors. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Validates one `VecRowInput` against Format 19 table `CHECK` invariants before touching SQL. */
export function validateVecRowInput(row: VecRowInput): void {
  if (!Number.isInteger(row.chunkNo) || row.chunkNo < 0 || row.chunkNo > VEC_CHUNK_NO_MAX) {
    throw new Error(`atom_vec chunk_no must be an integer in 0..${VEC_CHUNK_NO_MAX}`);
  }
  if (row.kind !== "passage" && row.kind !== "question") {
    throw new Error("atom_vec kind must be 'passage' or 'question'");
  }
  if (typeof row.pathKey !== "string" || row.pathKey.length === 0) {
    throw new Error("atom_vec path_key must be a non-empty string");
  }
  if (!Number.isInteger(row.startU16) || row.startU16 < 0) {
    throw new Error("atom_vec start_u16 must be a non-negative integer");
  }
  if (!Number.isInteger(row.endU16) || row.endU16 < row.startU16) {
    throw new Error("atom_vec end_u16 must be an integer >= start_u16");
  }
  if (!Number.isInteger(row.headingU16) || row.headingU16 < -1) {
    throw new Error("atom_vec heading_u16 must be an integer >= -1");
  }
  if (!(row.vec instanceof Uint8Array) || row.vec.byteLength < VEC_MIN_BYTES) {
    throw new Error(`atom_vec vec must be a Uint8Array of at least ${VEC_MIN_BYTES} bytes`);
  }
  if (!(row.contentHash instanceof Uint8Array) || row.contentHash.byteLength !== VEC_HASH_BYTES) {
    throw new Error(`atom_vec content_hash must be ${VEC_HASH_BYTES} bytes`);
  }
  if (!(row.inputHash instanceof Uint8Array) || row.inputHash.byteLength !== VEC_HASH_BYTES) {
    throw new Error(`atom_vec input_hash must be ${VEC_HASH_BYTES} bytes`);
  }
}

/** Validates every row plus batch-level uniqueness of `chunk_no` and `(kind, input_hash)`. */
export function validateVecRowBatch(rows: readonly VecRowInput[]): void {
  const seenChunks = new Set<number>();
  const seenInputs = new Set<string>();
  for (const row of rows) {
    validateVecRowInput(row);
    if (seenChunks.has(row.chunkNo)) {
      throw new Error(`Duplicate atom_vec chunk_no in batch: ${row.chunkNo}`);
    }
    seenChunks.add(row.chunkNo);
    const inputKey = `${row.kind}:${bytesToHex(row.inputHash)}`;
    if (seenInputs.has(inputKey)) {
      throw new Error(`Duplicate atom_vec (kind, input_hash) in batch for kind=${row.kind}`);
    }
    seenInputs.add(inputKey);
  }
}

/** Strict validation and deserialization of `store['vec_model']` JSON. */
export function parseVecModelState(json: string | null | undefined): VecModelState | null {
  if (typeof json !== "string" || json.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o.model_id !== "string" || o.model_id.length === 0 || o.model_id.length > 256) return null;
  if (typeof o.dim !== "number" || !Number.isInteger(o.dim) || o.dim < 1 || o.dim > 4_096) return null;
  if (o.quant !== "int8") return null;
  if (typeof o.prefix_id !== "string" || o.prefix_id.length > 256) return null;
  if (o.digest !== null && (typeof o.digest !== "string" || o.digest.length > 256)) return null;
  if (!Array.isArray(o.probe_vec) || o.probe_vec.length !== o.dim) return null;
  for (let i = 0; i < o.probe_vec.length; i++) {
    const v = o.probe_vec[i];
    if (typeof v !== "number" || !Number.isFinite(v) || !Number.isFinite(Math.fround(v))) return null;
  }
  if (o.sure_high !== null && (typeof o.sure_high !== "number" || !Number.isFinite(o.sure_high) || o.sure_high < -1 || o.sure_high > 1)) return null;
  if (o.sure_mid !== null && (typeof o.sure_mid !== "number" || !Number.isFinite(o.sure_mid) || o.sure_mid < -1 || o.sure_mid > 1)) return null;
  if (o.sure_high !== null && o.sure_mid !== null && o.sure_high < o.sure_mid) return null;
  const rawMarginFloor = o.sure_margin_floor;
  const rawMarginGap = o.sure_margin_gap;
  if (rawMarginFloor !== undefined && rawMarginFloor !== null && (typeof rawMarginFloor !== "number" || !Number.isFinite(rawMarginFloor) || rawMarginFloor < -1 || rawMarginFloor > 1)) return null;
  if (rawMarginGap !== undefined && rawMarginGap !== null && (typeof rawMarginGap !== "number" || !Number.isFinite(rawMarginGap) || rawMarginGap < 0 || rawMarginGap > 2)) return null;
  if ((rawMarginFloor === undefined) !== (rawMarginGap === undefined)) return null;
  if (rawMarginFloor !== undefined && (rawMarginFloor === null) !== (rawMarginGap === null)) return null;
  const rawDoorMid = o.door_mid;
  const rawDoorSpread = o.door_spread;
  if (rawDoorMid !== undefined && rawDoorMid !== null && (typeof rawDoorMid !== "number" || !Number.isFinite(rawDoorMid) || rawDoorMid < -1 || rawDoorMid > 1)) return null;
  if (rawDoorSpread !== undefined && rawDoorSpread !== null && (typeof rawDoorSpread !== "number" || !Number.isFinite(rawDoorSpread) || rawDoorSpread < 0 || rawDoorSpread > 1)) return null;
  if ((rawDoorMid === undefined) !== (rawDoorSpread === undefined)) return null;
  if (rawDoorMid !== undefined && (rawDoorMid === null) !== (rawDoorSpread === null)) return null;
  if (typeof o.calibrated !== "boolean") return null;
  return {
    model_id: o.model_id,
    dim: o.dim,
    quant: "int8",
    prefix_id: o.prefix_id,
    digest: o.digest,
    probe_vec: o.probe_vec.slice() as number[],
    sure_high: o.sure_high,
    sure_mid: o.sure_mid,
    ...(rawMarginFloor !== undefined
      ? {
          sure_margin_floor: rawMarginFloor as number | null,
          sure_margin_gap: rawMarginGap as number | null,
        }
      : {}),
    ...(rawDoorMid !== undefined
      ? {
          door_mid: rawDoorMid as number | null,
          door_spread: rawDoorSpread as number | null,
        }
      : {}),
    calibrated: o.calibrated,
  };
}

/** Validates and serializes `VecModelState` for `store['vec_model']` (strips any unexpected keys). */
export function serializeVecModelState(model: VecModelState): string {
  const clean: VecModelState = {
    model_id: model.model_id,
    dim: model.dim,
    quant: model.quant,
    prefix_id: model.prefix_id,
    digest: model.digest,
    probe_vec: model.probe_vec.slice(),
    sure_high: model.sure_high,
    sure_mid: model.sure_mid,
    ...(model.sure_margin_floor !== undefined ? { sure_margin_floor: model.sure_margin_floor } : {}),
    ...(model.sure_margin_gap !== undefined ? { sure_margin_gap: model.sure_margin_gap } : {}),
    ...(model.door_mid !== undefined ? { door_mid: model.door_mid } : {}),
    ...(model.door_spread !== undefined ? { door_spread: model.door_spread } : {}),
    calibrated: model.calibrated,
  };
  const json = JSON.stringify(clean);
  if (parseVecModelState(json) === null) {
    throw new Error("Invalid VecModelState");
  }
  return json;
}

/** Parses a raw non-negative integer value stored in `store['vec_gen'|'vec_seq'|'vec_floor']`. */
export function parseVecCounter(raw: string | null | undefined): number {
  if (typeof raw !== "string" || raw.length === 0) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/**
 * Reads the container memory limit from Linux cgroup v2 (`memory.max`) or v1 (`memory.limit_in_bytes`).
 * Returns `null` when unavailable, `"max"`, or effectively unlimited (`>= 2^50`).
 */
export function readCgroupMemoryLimitBytes(): number | null {
  const paths = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"];
  for (const path of paths) {
    try {
      if (!existsSync(path)) continue;
      const raw = readFileSync(path, "utf8").trim();
      if (raw === "" || raw === "max") continue;
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0 && n < CGROUP_UNLIMITED_BYTES) {
        return Math.floor(n);
      }
    } catch {
      // Ignore unreadable or non-Linux cgroup paths.
    }
  }
  return null;
}

/**
 * SM10: computes the default RAM cap `clamp(floor(machineBytes * 0.25), 64 MiB, 2 GiB)`,
 * treating Linux container cgroup limits as the machine memory when smaller than `os.totalmem()`.
 */
export function computeRamCapBytes(totalMemBytes: number = totalmem(), cgroupLimitBytes?: number | null): number {
  const host = Number.isFinite(totalMemBytes) && totalMemBytes > 0 ? totalMemBytes : VEC_RAM_CAP_MIN_BYTES;
  const cgroup = cgroupLimitBytes === undefined ? readCgroupMemoryLimitBytes() : cgroupLimitBytes;
  const effective =
    cgroup !== null && Number.isFinite(cgroup) && cgroup > 0 && cgroup < CGROUP_UNLIMITED_BYTES
      ? Math.min(host, cgroup)
      : host;
  const target = Math.floor(effective * VEC_RAM_CAP_FRACTION);
  return Math.min(VEC_RAM_CAP_MAX_BYTES, Math.max(VEC_RAM_CAP_MIN_BYTES, target));
}

/** Converts a SQLite/PostgreSQL binary value (`Uint8Array` or `Buffer`) into a detached `Uint8Array`. */
export function toUint8Copy(value: Uint8Array | ArrayBufferView): Uint8Array {
  const view = value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return Uint8Array.from(view);
}

/** Lean existing row read during `vecWriteAtom` diffing (omits `vec` blob and offset hints). */
export interface VecDiffRow {
  readonly chunkNo: number;
  readonly gen: number;
  readonly kind: PassageKind;
  readonly pathKey: string;
  readonly contentHash: Uint8Array;
  readonly inputHash: Uint8Array;
}

/** Swept atom metadata handed from word sweep Phase 2 to `vec_queue` enqueue. */
export interface VecSweepItem {
  readonly id: Id;
  readonly updatedAt: number;
}

/** Normalizes `atom_vec` row replacement order: returns exact rows to delete and rows to insert.
 * SM6: offsets (`start_u16`, `end_u16`, `heading_u16`) are hints only and are intentionally NOT
 * compared, so shifting earlier passages never rewrites unchanged rows.
 */
export function diffVecAtomRows(
  existing: readonly VecDiffRow[],
  next: readonly VecRowInput[],
  gen: number,
): { toDelete: VecDiffRow[]; toInsert: VecRowInput[] } {
  const keptChunkNos = new Set<number>();
  const toDelete: VecDiffRow[] = [];
  const nextByChunk = new Map<number, VecRowInput>();
  for (const row of next) {
    nextByChunk.set(row.chunkNo, row);
  }
  for (const old of existing) {
    const candidate = nextByChunk.get(old.chunkNo);
    const matches =
      candidate !== undefined &&
      old.gen === gen &&
      old.kind === candidate.kind &&
      old.pathKey === candidate.pathKey &&
      bytesEqual(old.contentHash, candidate.contentHash) &&
      bytesEqual(old.inputHash, candidate.inputHash);
    if (matches) {
      keptChunkNos.add(old.chunkNo);
    } else {
      toDelete.push(old);
    }
  }
  const toInsert = next.filter(row => !keptChunkNos.has(row.chunkNo));
  return { toDelete, toInsert };
}

/** Shared raw database row shape for full `atom_vec` reads (`vecReadAtomRows` / diffing). */
export interface RawVecRow {
  atom_id: string;
  chunk_no: number;
  gen: number;
  kind: PassageKind;
  path_key: string;
  start_u16: number;
  end_u16: number;
  heading_u16: number;
  vec: Uint8Array;
  content_hash: Uint8Array;
  input_hash: Uint8Array;
}

/** Encodes bytes as lowercase hex for PostgreSQL `decode(..., 'hex')` in batched JSONB inserts. */
export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

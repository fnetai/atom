// PT12: crash-leftover recovery (`<uuid>.process.json` beside persistent `running/` folders).
// Every crash record is treated as untrusted input (a flow shares Atom's OS account, A37),
// scoped by host `boot_id` and Linux `pid_ns`, read via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` +
// `fstat`, and ended in one batched parent-before-child wave via `runTerminationWave`.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  futimesSync,
  lstatSync,
  lutimesSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { removeFlowDir } from "../server/flows/process";
import type { Log } from "../server/serve";
import {
  bindLinuxPidfd,
  defaultKillProcess,
  matchesProcessIdentity,
  readSelfAncestors,
  runTerminationWave,
  TREE_END_PASS_MS,
  type EndTarget,
  type LinuxPidfd,
  type SafeSignalDeps,
  type SignalOutcome,
} from "./end";
import { readLinuxProcess } from "./linux-proc";
import { bindMacLibSystem, probeMacFlavor17, readMacProcess, type MacLibSystem } from "./macos-proc";
import { isValidPid } from "./spawn";
import type { ProcessSnapshotRow, TrackedDescendant } from "./tree";

export const CRASH_RECORD_VERSION = 1;
export const CRASH_RECORD_SUFFIX = ".process.json";
export const CRASH_RECORD_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CRASH_RECORD_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.process\.json$/;
/** PT12: strict byte ceiling on any `<uuid>.process.json` file (64 KiB). */
export const MAX_CRASH_RECORD_BYTES = 65_536;
/** PT12: maximum tracked descendants serialized into one crash record (fits well under 64 KiB). */
export const MAX_CRASH_DESCENDANTS = 512;
/** PT12: maximum dead-owner crash records processed in a single sweep. */
export const MAX_SWEEP_RECORDS = 1_024;
/** PT12: maximum distinct live process targets signalled in a single batched wave. */
export const MAX_SWEEP_TARGETS = 4_096;
/** PT12: hard ceiling on `.process.json` candidates examined per sweep (defends startup against hostile file floods). */
export const MAX_SWEEP_INSPECTED = 4_096;
/** PT12: hard ceiling on total process refs inspected across dead-owner records per sweep. */
export const MAX_SWEEP_REFS_INSPECTED = 16_384;
/** PT12: minimum interval between periodic descendant-change rewrites for the same UUID (1 Hz cap). */
export const MIN_CRASH_WRITE_INTERVAL_MS = 1_000;

const BOOT_ID_RE = /^[0-9A-Za-z._-]{1,128}$/;
const PID_NS_RE = /^pid:\[\d+\]$/;
const DECIMAL_RE = /^\d{1,20}$/;
const DEFAULT_POLL_MS = 15;
const UTF8_DECODER = new TextDecoder();

export interface CrashProcessRef {
  readonly pid: number;
  readonly startTime: string;
  readonly uniqueId?: string;
}

export interface CrashRecord {
  readonly version: 1;
  readonly boot_id: string;
  readonly pid_ns?: string;
  readonly owner: CrashProcessRef;
  readonly root: CrashProcessRef;
  readonly descendants: readonly CrashProcessRef[];
}

export interface CrashWriteOptions {
  /** Monotonic or wall-clock ms for 1 Hz write coalescing (defaults to `performance.now()`). */
  nowMs?: number;
  /** Bypass the 1 Hz throttle (still skips byte-identical payloads). */
  force?: boolean;
}

export type CrashWriteOutcome =
  | { readonly status: "written" }
  | { readonly status: "unchanged" }
  | { readonly status: "throttled"; readonly retryAfterMs: number }
  | { readonly status: "failed" };

export interface CrashRecordStore {
  /** Whether host identity (`boot_id`, Linux `pid_ns`, `owner`) was acquired (`false` = fail-closed no-op). */
  readonly enabled: boolean;
  /** Reads a live process identity using this store's platform reader (for capturing `root` at spawn). */
  readProcess(pid: number): ProcessSnapshotRow | null;
  /** Atomically writes `0600` `<uuid>.process.json` beside `<runningDir>/<uuid>`, reporting throttle retry delay. */
  writeOutcome(
    uuid: string,
    root: CrashProcessRef,
    descendants?: readonly TrackedDescendant[],
    opts?: CrashWriteOptions,
  ): CrashWriteOutcome;
  /** Atomically writes `0600` `<uuid>.process.json` beside `<runningDir>/<uuid>` (deduped & throttled). */
  write(
    uuid: string,
    root: CrashProcessRef,
    descendants?: readonly TrackedDescendant[],
    opts?: CrashWriteOptions,
  ): boolean;
  /** Touches `<runningDir>/<uuid>` and `<runningDir>/<uuid>.process.json` without following symlinks. */
  touch(uuid: string, nowMs: number): void;
  /** Unlinks `<runningDir>/<uuid>.process.json` without following symlinks (called strictly after PT3). */
  remove(uuid: string): void;
}

export interface CrashStoreOptions {
  platform?: NodeJS.Platform;
  selfPid?: number;
  bootId?: string | null;
  pidNs?: string | null;
  useFlavor17?: boolean;
  readProcess?: (pid: number) => ProcessSnapshotRow | null;
  macLib?: MacLibSystem | null;
  log?: Log;
}

export interface SweepCrashOptions {
  platform?: NodeJS.Platform;
  selfPid?: number;
  bootId?: string | null;
  pidNs?: string | null;
  useFlavor17?: boolean;
  readProcess?: (pid: number) => ProcessSnapshotRow | null;
  ancestors?: ReadonlySet<number>;
  macLib?: MacLibSystem | null;
  pidfd?: LinuxPidfd | null;
  killProcess?: (pid: number, signal: "SIGTERM" | "SIGKILL") => SignalOutcome;
  passMs?: number;
  pollMs?: number;
  maxRecords?: number;
  maxTargets?: number;
  maxInspected?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: Log;
}

export interface SweepCrashResult {
  readonly swept: number;
  readonly rejected: number;
  readonly skippedLiveOwner: number;
  readonly skippedOtherPidNs: number;
  readonly clearedStaleBoot: number;
  readonly targetsSignalled: number;
  readonly failedClosed: boolean;
}

interface RealDirIdentity {
  readonly normalized: string;
  readonly dev: number;
  readonly ino: number;
}

function currentEuid(): number | null {
  return process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
}

/**
 * PT12: normalizes a directory path without following symlinks and rejects NUL bytes, trailing
 * slashes (which make POSIX `lstat` follow a symlink), or unnormalized `..`/`.` traversal.
 */
function normalizeNoTrailSlash(dirPath: string): string | null {
  if (dirPath.length === 0 || dirPath.includes("\0") || !isAbsolute(dirPath)) return null;
  const trimmed = dirPath.length > 1 ? dirPath.replace(/\/+$/, "") : dirPath;
  if (trimmed.length === 0) return null;
  if (resolve(trimmed) !== trimmed) return null;
  return trimmed;
}

function readRealOwnedDirIdentity(dirPath: string): RealDirIdentity | null {
  const normalized = normalizeNoTrailSlash(dirPath);
  if (normalized === null) return null;
  try {
    const st = lstatSync(normalized);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const euid = currentEuid();
    if (euid !== null && st.uid !== euid) return null;
    return { normalized, dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

function isSameRealOwnedDir(dirPath: string, expected: RealDirIdentity): boolean {
  const current = readRealOwnedDirIdentity(dirPath);
  return (
    current !== null &&
    current.normalized === expected.normalized &&
    current.dev === expected.dev &&
    current.ino === expected.ino
  );
}

/** PT12: checks that `dirPath` is a real, non-symlink, `euid`-owned directory (immune to trailing-slash symlink bypass). */
export function isRealOwnedDir(dirPath: string): boolean {
  return readRealOwnedDirIdentity(dirPath) !== null;
}

/**
 * PT12: updates atime/mtime on `targetPath` without following symlinks (`lutimesSync`, falling back
 * strictly to `O_NOFOLLOW` + `futimesSync` — never symlink-following `utimesSync`).
 */
export function touchNoFollow(targetPath: string, nowMs: number): void {
  const normalized = normalizeNoTrailSlash(targetPath);
  if (normalized === null) return;
  const at = new Date(nowMs);
  try {
    lutimesSync(normalized, at, at);
    return;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "ENOSYS") return;
  }
  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(normalized, flags);
    futimesSync(fd, at, at);
  } catch {
    // Missing, symlink (`ELOOP`), or gone meanwhile.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

/** PT12: reads the host boot session identifier (`kern.bootsessionuuid` on macOS, `/proc/sys/kernel/random/boot_id` on Linux). */
export function readHostBootId(
  platform: NodeJS.Platform = process.platform,
  macLib?: MacLibSystem | null,
): string | null {
  try {
    if (platform === "darwin") {
      const lib = macLib !== undefined ? macLib : bindMacLibSystem("darwin");
      const raw = lib?.readBootSessionUuid?.()?.trim() ?? "";
      return BOOT_ID_RE.test(raw) ? raw : null;
    }
    if (platform === "linux") {
      const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return BOOT_ID_RE.test(raw) ? raw : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** PT12: reads Linux's canonical PID namespace identifier (`pid:[<inode>]`) or returns `null` if unavailable. */
export function readHostLinuxPidNs(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "linux") return null;
  try {
    const target = readlinkSync("/proc/self/ns/pid").trim();
    return PID_NS_RE.test(target) ? target : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactAllowedKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set<string>([...required, ...optional]);
  // `Object.getOwnPropertyNames` catches `"__proto__"` created by `JSON.parse('{"__proto__": ...}')`.
  const names = Object.getOwnPropertyNames(obj);
  for (const key of names) {
    if (key === "__proto__" || !allowed.has(key)) return false;
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
  }
  return true;
}

function parseProcessRef(value: unknown): CrashProcessRef | null {
  if (!isPlainObject(value)) return null;
  if (!hasExactAllowedKeys(value, ["pid", "startTime"], ["uniqueId"])) return null;
  const { pid, startTime, uniqueId } = value;
  if (typeof pid !== "number" || !isValidPid(pid)) return null;
  if (typeof startTime !== "string" || !DECIMAL_RE.test(startTime)) return null;
  if (uniqueId !== undefined) {
    if (typeof uniqueId !== "string" || !DECIMAL_RE.test(uniqueId)) return null;
    return { pid, startTime, uniqueId };
  }
  return { pid, startTime };
}

/**
 * PT12: parses and validates an untrusted `.process.json` payload against the exact allowlisted schema.
 * Rejects malformed JSON, `__proto__`/unknown keys, invalid PIDs (`<= 1` or `> INT32_MAX`),
 * non-decimal `startTime`/`uniqueId`, missing Linux `pid_ns`, or `> 512` descendants.
 */
export function parseCrashRecord(text: string, platform: NodeJS.Platform = process.platform): CrashRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const required =
    platform === "linux"
      ? (["version", "boot_id", "pid_ns", "owner", "root", "descendants"] as const)
      : (["version", "boot_id", "owner", "root", "descendants"] as const);
  if (!hasExactAllowedKeys(raw, required)) return null;
  if (raw.version !== CRASH_RECORD_VERSION) return null;
  if (typeof raw.boot_id !== "string" || !BOOT_ID_RE.test(raw.boot_id)) return null;

  let pidNs: string | undefined;
  if (platform === "linux") {
    if (typeof raw.pid_ns !== "string" || !PID_NS_RE.test(raw.pid_ns)) return null;
    pidNs = raw.pid_ns;
  }

  const owner = parseProcessRef(raw.owner);
  const root = parseProcessRef(raw.root);
  if (owner === null || root === null) return null;

  if (!Array.isArray(raw.descendants) || raw.descendants.length > MAX_CRASH_DESCENDANTS) return null;
  const descendants: CrashProcessRef[] = [];
  for (const item of raw.descendants) {
    const parsed = parseProcessRef(item);
    if (parsed === null) return null;
    descendants.push(parsed);
  }

  return {
    version: CRASH_RECORD_VERSION,
    boot_id: raw.boot_id,
    ...(pidNs !== undefined ? { pid_ns: pidNs } : {}),
    owner,
    root,
    descendants,
  };
}

function buildReader(
  platform: NodeJS.Platform,
  selfPid: number,
  explicitRead?: (pid: number) => ProcessSnapshotRow | null,
  explicitFlavor17?: boolean,
  macLib?: MacLibSystem | null,
): { readProcess: (pid: number) => ProcessSnapshotRow | null; useFlavor17: boolean } {
  if (explicitRead !== undefined) {
    return {
      readProcess: explicitRead,
      useFlavor17: explicitFlavor17 ?? platform === "darwin",
    };
  }
  if (platform === "darwin") {
    const lib = macLib !== undefined ? macLib : bindMacLibSystem("darwin");
    const flavor17 = explicitFlavor17 ?? probeMacFlavor17(lib, selfPid);
    return {
      readProcess: pid => readMacProcess(pid, flavor17, lib),
      useFlavor17: flavor17,
    };
  }
  if (platform === "linux") {
    return {
      readProcess: pid => readLinuxProcess(pid),
      useFlavor17: false,
    };
  }
  return {
    readProcess: () => null,
    useFlavor17: false,
  };
}

function safeUnlinkNonDir(targetPath: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isDirectory() && !st.isSymbolicLink()) return;
    unlinkSync(targetPath);
  } catch {
    // Already gone or inaccessible.
  }
}

function readBoundedRegularFile(
  fullPath: string,
): { kind: "ok"; text: string } | { kind: "dir" } | { kind: "wrong_uid" } | { kind: "invalid" } {
  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(fullPath, flags);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "EISDIR") return { kind: "dir" };
    return { kind: "invalid" };
  }

  try {
    const st = fstatSync(fd);
    if (st.isDirectory()) return { kind: "dir" };
    if (!st.isFile()) return { kind: "invalid" };
    const euid = currentEuid();
    if (euid !== null && st.uid !== euid) return { kind: "wrong_uid" };
    if (st.size > MAX_CRASH_RECORD_BYTES) return { kind: "invalid" };

    const limit = MAX_CRASH_RECORD_BYTES + 1;
    const buf = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const n = readSync(fd, buf, offset, limit - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > MAX_CRASH_RECORD_BYTES) return { kind: "invalid" };
    return { kind: "ok", text: UTF8_DECODER.decode(buf.subarray(0, offset)) };
  } catch {
    return { kind: "invalid" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure.
    }
  }
}

function sanitizeRefForWrite(
  ref: { pid: number; startTime: string; uniqueId?: string },
  useFlavor17: boolean,
): CrashProcessRef | null {
  if (!isValidPid(ref.pid) || !DECIMAL_RE.test(ref.startTime)) return null;
  if (useFlavor17 && ref.uniqueId !== undefined && DECIMAL_RE.test(ref.uniqueId)) {
    return { pid: ref.pid, startTime: ref.startTime, uniqueId: ref.uniqueId };
  }
  return { pid: ref.pid, startTime: ref.startTime };
}

function crashTargetKey(ref: Pick<CrashProcessRef, "pid" | "startTime" | "uniqueId">): string {
  return `${ref.pid}:${ref.startTime}:${ref.uniqueId ?? ""}`;
}

/**
 * PT12: opens a crash-record writer/toucher/remover bound to a persistent `runningDir`.
 * Fails closed (`enabled: false`, zero writes) if `boot_id`, Linux `pid_ns`, or Atom's own
 * process identity cannot be read.
 */
export function openCrashRecordStore(
  runningDir: string,
  options: CrashStoreOptions = {},
): CrashRecordStore {
  const platform = options.platform ?? process.platform;
  const selfPid = options.selfPid ?? process.pid;
  const { readProcess, useFlavor17 } = buildReader(
    platform,
    selfPid,
    options.readProcess,
    options.useFlavor17,
    options.macLib,
  );
  const bootId = options.bootId !== undefined ? options.bootId : readHostBootId(platform, options.macLib);
  const pidNs =
    platform === "linux"
      ? options.pidNs !== undefined
        ? options.pidNs
        : readHostLinuxPidNs(platform)
      : undefined;

  // Note: when Atom itself is container PID 1 (`isValidPid(1) === false`), the kernel destroys the
  // entire PID namespace upon PID 1 exit so no same-namespace crash leftovers can survive; failing
  // closed here also preserves PT12's strict `2 <= pid <= 2_147_483_647` invariant on `owner`.
  const ownerRow = isValidPid(selfPid) ? readProcess(selfPid) : null;
  const owner =
    ownerRow !== null && !ownerRow.zombie ? sanitizeRefForWrite(ownerRow, useFlavor17) : null;

  const validBootId = typeof bootId === "string" && BOOT_ID_RE.test(bootId) ? bootId : null;
  const validPidNs =
    platform === "linux"
      ? typeof pidNs === "string" && PID_NS_RE.test(pidNs)
        ? pidNs
        : null
      : undefined;

  const disabled: CrashRecordStore = {
    enabled: false,
    readProcess: () => null,
    writeOutcome: () => ({ status: "failed" }),
    write: () => false,
    touch(uuid, nowMs) {
      if (!CRASH_RECORD_UUID_RE.test(uuid) || !isRealOwnedDir(runningDir)) return;
      touchNoFollow(join(runningDir, uuid), nowMs);
    },
    remove(uuid) {
      if (!CRASH_RECORD_UUID_RE.test(uuid) || !isRealOwnedDir(runningDir)) return;
      safeUnlinkNonDir(join(runningDir, `${uuid}${CRASH_RECORD_SUFFIX}`));
    },
  };

  if (validBootId === null || (platform === "linux" && validPidNs === null) || owner === null) {
    return disabled;
  }

  const lastWrittenJsonByUuid = new Map<string, string>();
  const lastWrittenAtByUuid = new Map<string, number>();
  const lastDescCountByUuid = new Map<string, number>();

  const writeOutcome = (
    uuid: string,
    rootInput: CrashProcessRef,
    descendantsInput: readonly TrackedDescendant[] = [],
    opts: CrashWriteOptions = {},
  ): CrashWriteOutcome => {
    if (!CRASH_RECORD_UUID_RE.test(uuid) || !isRealOwnedDir(runningDir)) return { status: "failed" };
    const root = sanitizeRefForWrite(rootInput, useFlavor17);
    if (root === null) return { status: "failed" };

    const descendants: CrashProcessRef[] = [];
    for (const item of descendantsInput) {
      if (descendants.length >= MAX_CRASH_DESCENDANTS) break;
      if (item.pid === selfPid) continue;
      const clean = sanitizeRefForWrite(item, useFlavor17);
      if (clean !== null) descendants.push(clean);
    }

    const payload: CrashRecord = {
      version: CRASH_RECORD_VERSION,
      boot_id: validBootId,
      ...(typeof validPidNs === "string" ? { pid_ns: validPidNs } : {}),
      owner,
      root,
      descendants,
    };
    const json = JSON.stringify(payload);
    if (Buffer.byteLength(json, "utf8") > MAX_CRASH_RECORD_BYTES) return { status: "failed" };

    // Skip byte-identical rewrites (e.g. descendant churn past the 512 cap).
    if (lastWrittenJsonByUuid.get(uuid) === json) return { status: "unchanged" };
    const nowMs = opts.nowMs ?? performance.now();
    const prevAt = lastWrittenAtByUuid.get(uuid);
    const prevCount = lastDescCountByUuid.get(uuid) ?? 0;
    const firstDescendantsAppeared = prevCount === 0 && descendants.length > 0;
    if (!opts.force && !firstDescendantsAppeared && prevAt !== undefined && nowMs - prevAt < MIN_CRASH_WRITE_INTERVAL_MS) {
      const retryAfterMs = Math.max(1, Math.ceil(MIN_CRASH_WRITE_INTERVAL_MS - (nowMs - prevAt)));
      return { status: "throttled", retryAfterMs };
    }

    // Temp filename deliberately does NOT end in `.process.json` so concurrent sweeps ignore it.
    const tmpName = `.tmp-${uuid}-${randomBytes(6).toString("hex")}`;
    const tmpPath = join(runningDir, tmpName);
    const finalPath = join(runningDir, `${uuid}${CRASH_RECORD_SUFFIX}`);
    let fd: number | null = null;
    try {
      const flags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0);
      fd = openSync(tmpPath, flags, 0o600);
      writeSync(fd, json, null, "utf8");
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // Best-effort under restrictive filesystems; open already requested 0600.
      }
      closeSync(fd);
      fd = null;
      renameSync(tmpPath, finalPath);
      lastWrittenJsonByUuid.set(uuid, json);
      lastWrittenAtByUuid.set(uuid, nowMs);
      lastDescCountByUuid.set(uuid, descendants.length);
      return { status: "written" };
    } catch {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failure.
        }
      }
      safeUnlinkNonDir(tmpPath);
      return { status: "failed" };
    }
  };

  return {
    enabled: true,
    readProcess,
    writeOutcome,

    write(uuid, rootInput, descendantsInput = [], opts = {}) {
      const res = writeOutcome(uuid, rootInput, descendantsInput, opts);
      return res.status === "written" || res.status === "unchanged";
    },

    touch(uuid, nowMs) {
      if (!CRASH_RECORD_UUID_RE.test(uuid) || !isRealOwnedDir(runningDir)) return;
      touchNoFollow(join(runningDir, uuid), nowMs);
      touchNoFollow(join(runningDir, `${uuid}${CRASH_RECORD_SUFFIX}`), nowMs);
    },

    remove(uuid) {
      lastWrittenJsonByUuid.delete(uuid);
      lastWrittenAtByUuid.delete(uuid);
      lastDescCountByUuid.delete(uuid);
      if (!CRASH_RECORD_UUID_RE.test(uuid) || !isRealOwnedDir(runningDir)) return;
      safeUnlinkNonDir(join(runningDir, `${uuid}${CRASH_RECORD_SUFFIX}`));
    },
  };
}

/**
 * PT12: sweeps dead-owner `<uuid>.process.json` crash records in `runningDir` in one batched
 * parent-before-child wave, strictly BEFORE `F5`'s `LEFT_MS` folder sweep (or on CLI stop/remove/uninstall).
 *
 * Fails closed (zero signals, zero deletions) if `boot_id` or Linux `pid_ns` cannot be read.
 * Skips live-owner records and other-`pid_ns` records untouched (`F5`'s `swept()` reclaims stale
 * other-`pid_ns` files once older than `LEFT_MS`).
 */
export async function sweepCrashLeftovers(
  runningDir: string,
  options: SweepCrashOptions = {},
): Promise<SweepCrashResult> {
  const empty = (failedClosed: boolean): SweepCrashResult => ({
    swept: 0,
    rejected: 0,
    skippedLiveOwner: 0,
    skippedOtherPidNs: 0,
    clearedStaleBoot: 0,
    targetsSignalled: 0,
    failedClosed,
  });

  const dirIdentity = readRealOwnedDirIdentity(runningDir);
  if (dirIdentity === null) return empty(false);
  const safeRunningDir = dirIdentity.normalized;

  const platform = options.platform ?? process.platform;
  const selfPid = options.selfPid ?? process.pid;
  const bootId = options.bootId !== undefined ? options.bootId : readHostBootId(platform, options.macLib);
  const pidNs =
    platform === "linux"
      ? options.pidNs !== undefined
        ? options.pidNs
        : readHostLinuxPidNs(platform)
      : undefined;

  if (typeof bootId !== "string" || !BOOT_ID_RE.test(bootId)) {
    return empty(true);
  }
  if (platform === "linux" && (typeof pidNs !== "string" || !PID_NS_RE.test(pidNs))) {
    return empty(true);
  }

  const { readProcess, useFlavor17 } = buildReader(
    platform,
    selfPid,
    options.readProcess,
    options.useFlavor17,
    options.macLib,
  );
  const ancestors = options.ancestors ?? readSelfAncestors(platform, selfPid, options.macLib);
  const pidfd = options.pidfd !== undefined ? options.pidfd : bindLinuxPidfd(platform);
  const killProcess = options.killProcess ?? defaultKillProcess;
  const passMs = Math.max(0, options.passMs ?? TREE_END_PASS_MS);
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? DEFAULT_POLL_MS));
  const maxRecords = Math.max(1, Math.floor(options.maxRecords ?? MAX_SWEEP_RECORDS));
  const maxTargets = Math.max(1, Math.floor(options.maxTargets ?? MAX_SWEEP_TARGETS));
  const maxInspected = Math.max(1, Math.floor(options.maxInspected ?? MAX_SWEEP_INSPECTED));
  const sleep = options.sleep ?? (ms => Bun.sleep(ms));
  const now = options.now ?? (() => performance.now());

  let entries: string[];
  try {
    entries = readdirSync(safeRunningDir).sort();
  } catch {
    return empty(false);
  }

  let rejected = 0;
  let skippedLiveOwner = 0;
  let skippedOtherPidNs = 0;
  let clearedStaleBoot = 0;
  let inspectedCandidates = 0;
  let inspectedRefs = 0;

  const processedRecords: Array<{ uuid: string; recordPath: string }> = [];
  const seenTargetKeys = new Set<string>();
  const batchedTargets: EndTarget[] = [];

  for (const name of entries) {
    if (!name.endsWith(CRASH_RECORD_SUFFIX)) continue;
    if (inspectedCandidates >= maxInspected) break;
    inspectedCandidates++;

    const fullPath = join(safeRunningDir, name);
    if (!CRASH_RECORD_FILE_RE.test(name)) {
      // Hostile non-UUID `.process.json` filename (e.g. `...process.json`): unlink if not a directory, never `removeFlowDir`.
      safeUnlinkNonDir(fullPath);
      rejected++;
      continue;
    }

    const readRes = readBoundedRegularFile(fullPath);
    if (readRes.kind === "dir" || readRes.kind === "wrong_uid") {
      rejected++;
      continue;
    }
    if (readRes.kind === "invalid") {
      safeUnlinkNonDir(fullPath);
      rejected++;
      continue;
    }

    const record = parseCrashRecord(readRes.text, platform);
    if (record === null) {
      safeUnlinkNonDir(fullPath);
      rejected++;
      continue;
    }

    if (record.boot_id !== bootId) {
      safeUnlinkNonDir(fullPath);
      clearedStaleBoot++;
      continue;
    }

    if (platform === "linux" && record.pid_ns !== pidNs) {
      // Peer container in another PID namespace: skip untouched (F5 `swept()` reclaims if older than LEFT_MS).
      skippedOtherPidNs++;
      continue;
    }

    const ownerRow = readProcess(record.owner.pid);
    if (matchesProcessIdentity(record.owner, ownerRow, useFlavor17)) {
      skippedLiveOwner++;
      continue;
    }

    const allRefs: CrashProcessRef[] = [record.root, ...record.descendants];
    const hasHostileTarget = allRefs.some(ref => ref.pid === selfPid || ancestors.has(ref.pid));
    if (hasHostileTarget) {
      // Hostile record targeting Atom itself or an ancestor: reject without signalling or calling `removeFlowDir`.
      safeUnlinkNonDir(fullPath);
      rejected++;
      continue;
    }

    // Dead owner: respect per-sweep record, live-target, and total-ref inspection caps without dropping unprocessed records.
    if (processedRecords.length >= maxRecords) break;

    const freshTargets: EndTarget[] = [];
    const freshKeys = new Set<string>();
    let exceededTargetCap = false;
    let exceededRefCap = false;
    for (const ref of allRefs) {
      if (inspectedRefs >= MAX_SWEEP_REFS_INSPECTED) {
        exceededRefCap = true;
        break;
      }
      inspectedRefs++;
      const key = crashTargetKey(ref);
      if (seenTargetKeys.has(key) || freshKeys.has(key)) continue;
      // Only confirmed-live processes count toward `maxTargets` so dead-PID decoys cannot starve live recovery.
      if (!matchesProcessIdentity(ref, readProcess(ref.pid), useFlavor17)) continue;
      if (batchedTargets.length + freshTargets.length >= maxTargets) {
        exceededTargetCap = true;
        break;
      }
      freshKeys.add(key);
      freshTargets.push({
        pid: ref.pid,
        startTime: ref.startTime,
        ...(ref.uniqueId !== undefined ? { uniqueId: ref.uniqueId } : {}),
        name: "leftover",
      });
    }
    if ((exceededTargetCap || exceededRefCap) && processedRecords.length > 0) {
      // Leave this record intact for a subsequent sweep rather than partially processing it.
      break;
    }

    for (const key of freshKeys) seenTargetKeys.add(key);
    for (const target of freshTargets) batchedTargets.push(target);
    const uuid = name.slice(0, -CRASH_RECORD_SUFFIX.length);
    processedRecords.push({ uuid, recordPath: fullPath });
  }

  let targetsSignalled = 0;
  if (batchedTargets.length > 0) {
    const deps: SafeSignalDeps = {
      selfPid,
      ancestors,
      useFlavor17,
      readProcess,
      pidfd,
      killProcess,
    };
    const wave = await runTerminationWave(batchedTargets, deps, {
      passMs,
      pollMs,
      deadlineAt: now() + passMs,
      sleep,
      now,
    });
    targetsSignalled = wave.signalledCount;
  }

  // Re-verify `(dev, ino)` on `runningDir` across the async termination wave to block TOCTOU symlink swaps.
  let cleanedRecords = 0;
  for (const item of processedRecords) {
    if (!isSameRealOwnedDir(safeRunningDir, dirIdentity)) break;
    // Always delete `.process.json` after the wave (even if a target was EPERM or D-state).
    safeUnlinkNonDir(item.recordPath);
    cleanedRecords++;
    const folderPath = join(safeRunningDir, item.uuid);
    if (dirname(resolve(folderPath)) === safeRunningDir && isSameRealOwnedDir(safeRunningDir, dirIdentity)) {
      try {
        removeFlowDir(folderPath);
      } catch {
        // Best-effort folder cleanup.
      }
    }
  }

  if (cleanedRecords > 0 || targetsSignalled > 0) {
    options.log?.info(
      `crash recovery: swept=${cleanedRecords} signalled=${targetsSignalled} rejected=${rejected}`,
    );
  }

  return {
    swept: cleanedRecords,
    rejected,
    skippedLiveOwner,
    skippedOtherPidNs,
    clearedStaleBoot,
    targetsSignalled,
    failedClosed: false,
  };
}

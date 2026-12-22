// PT2, PT16: macOS process inspection primitives via `bun:ffi` (`libSystem.B.dylib`).
// Uses `PROC_PIDUNIQIDENTIFIERINFO` (flavor 17: `p_uniqueid` / `p_puniqueid`), `PROC_PIDTBSDINFO`
// (flavor 3), and `sysctl KERN_PROC_PID` (which reads root-owned ancestors like `launchd` where
// `PROC_PIDTBSDINFO` returns 0). Degrades cleanly to `(pid, start_time_us)` if flavor 17 fails.

import { dlopen, FFIType, ptr } from "bun:ffi";
import { isValidPid } from "./spawn";

export const PROC_PIDTBSDINFO = 3;
export const PROC_PIDTASKINFO = 4;
export const PROC_PIDUNIQIDENTIFIERINFO = 17;
export const RUSAGE_INFO_V4 = 4;
export const CTL_KERN = 1;
export const KERN_PROC = 14;
export const KERN_PROC_PID = 1;
/** Darwin `<sys/proc.h>` `SZOMB` (process is a zombie waiting to be reaped). */
export const MAC_SZOMB = 5;

// Verified byte offsets on Darwin arm64 (macOS 26/27):
// `struct proc_bsdinfo` (136 bytes):
const BSD_SIZE = 136;
const BSD_STATUS_OFF = 4;
const BSD_PID_OFF = 12;
const BSD_PPID_OFF = 16;
const BSD_COMM_OFF = 48;
const BSD_COMM_LEN = 16;
const BSD_NAME_OFF = 64;
const BSD_NAME_LEN = 32;
const BSD_START_SEC_OFF = 120;
const BSD_START_USEC_OFF = 128;

// `struct proc_taskinfo` (96 bytes):
const TASK_SIZE = 96;
const TASK_RESIDENT_OFF = 8;

// `struct rusage_info_v4` (296 bytes, `<sys/resource.h>`):
const RUSAGE_V4_SIZE = 296;
const RUSAGE_PHYS_FOOTPRINT_OFF = 72;

// `struct proc_uniqidentifierinfo` (56 bytes, private XNU `proc_info_private.h`):
const UNIQ_SIZE = 56;
const UNIQ_ID_OFF = 16;
const UNIQ_PARENT_ID_OFF = 24;

// `struct kinfo_proc` (648 bytes):
const KINFO_SIZE = 648;
const KINFO_START_SEC_OFF = 0;
const KINFO_START_USEC_OFF = 8;
const KINFO_STAT_OFF = 36;
const KINFO_PID_OFF = 40;
const KINFO_COMM_OFF = 243;
const KINFO_COMM_LEN = 17;
const KINFO_PPID_OFF = 560;

const MAX_PID_SCAN = 32_768;
const MAX_ANCESTOR_HOPS = 256;

const utf8Decoder = new TextDecoder();

export interface MacProcessSnapshotEntry {
  pid: number;
  ppid: number;
  /** Process start time in microseconds since Unix epoch as a canonical decimal string. */
  startTime: string;
  /** `p_uniqueid` as a canonical unsigned decimal string when flavor 17 answered. */
  uniqueId?: string;
  /** `p_puniqueid` as a canonical unsigned decimal string when flavor 17 answered. */
  parentUniqueId?: string;
  name: string;
  /** True when the process is already in Darwin `SZOMB` state (never counted as live). */
  zombie?: boolean;
}

export interface MacLibSystem {
  listAllPids(): number[];
  readBsdInfo(pid: number): { pid: number; ppid: number; startTimeUs: string; name: string; zombie?: boolean } | null;
  readUniqInfo(pid: number): { uniqueId: string; parentUniqueId: string } | null;
  readKinfoProc(pid: number): { pid: number; ppid: number; startTimeUs: string; name: string; zombie?: boolean } | null;
  /** PT7: reads `ri_phys_footprint` (`proc_pid_rusage` V4), falling back to `PROC_PIDTASKINFO` `pti_resident_size`. */
  readMemoryBytes?(pid: number): number | null;
  readBootSessionUuid?(): string | null;
}

function readCString(bytes: Uint8Array, offset: number, maxLen: number): string {
  let end = offset;
  const limit = Math.min(bytes.length, offset + maxLen);
  while (end < limit && bytes[end] !== 0) end++;
  if (end === offset) return "";
  return utf8Decoder.decode(bytes.subarray(offset, end));
}

function toMicrosString(sec: bigint, usec: bigint): string {
  if (sec < 0n || usec < 0n) return "0";
  return (sec * 1_000_000n + usec).toString();
}

let cachedMacLib: MacLibSystem | null | undefined;

/**
 * PT2, PT16: lazily binds macOS `libSystem.B.dylib` symbols (`proc_listallpids`, `proc_pidinfo`,
 * `sysctl`). Returns `null` on non-macOS or if `dlopen` fails.
 */
export function bindMacLibSystem(platform: NodeJS.Platform = process.platform): MacLibSystem | null {
  if (platform !== "darwin" || process.platform !== "darwin") return null;
  if (cachedMacLib !== undefined) return cachedMacLib;

  try {
    const lib = dlopen("libSystem.B.dylib", {
      proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      sysctl: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
        returns: FFIType.i32,
      },
      sysctlbyname: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
        returns: FFIType.i32,
      },
    });

    let pidBuf = new Int32Array(4096);
    const bsdBuf = new Uint8Array(144);
    const bsdDv = new DataView(bsdBuf.buffer);
    const uniqBuf = new Uint8Array(64);
    const uniqDv = new DataView(uniqBuf.buffer);
    const taskBuf = new Uint8Array(TASK_SIZE);
    const taskDv = new DataView(taskBuf.buffer);
    const rusageBuf = new Uint8Array(RUSAGE_V4_SIZE);
    const rusageDv = new DataView(rusageBuf.buffer);
    const mib = new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_PID, 0]);
    const kinfoBuf = new Uint8Array(KINFO_SIZE);
    const kinfoDv = new DataView(kinfoBuf.buffer);
    const kinfoLen = new BigUint64Array(1);
    const bootUuidKey = new TextEncoder().encode("kern.bootsessionuuid\0");
    const bootUuidBuf = new Uint8Array(128);
    const bootUuidLen = new BigUint64Array(1);

    cachedMacLib = {
      listAllPids(): number[] {
        // `proc_listallpids` returns the NUMBER of PIDs written (not byte length).
        let count = lib.symbols.proc_listallpids(ptr(pidBuf), pidBuf.byteLength);
        while (count >= pidBuf.length && pidBuf.length < MAX_PID_SCAN) {
          pidBuf = new Int32Array(Math.min(MAX_PID_SCAN, pidBuf.length * 2));
          count = lib.symbols.proc_listallpids(ptr(pidBuf), pidBuf.byteLength);
        }
        if (count <= 0) return [];
        const out: number[] = [];
        const limit = Math.min(count, pidBuf.length);
        for (let i = 0; i < limit; i++) {
          const p = pidBuf[i]!;
          if (isValidPid(p)) out.push(p);
        }
        return out;
      },

      readBsdInfo(pid: number) {
        if (!isValidPid(pid)) return null;
        const ret = lib.symbols.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0n, ptr(bsdBuf), bsdBuf.byteLength);
        if (ret < BSD_SIZE) return null;
        const reportedPid = bsdDv.getUint32(BSD_PID_OFF, true);
        if (reportedPid !== pid) return null;
        const status = bsdDv.getUint32(BSD_STATUS_OFF, true);
        const ppid = bsdDv.getUint32(BSD_PPID_OFF, true);
        const name = readCString(bsdBuf, BSD_NAME_OFF, BSD_NAME_LEN) || readCString(bsdBuf, BSD_COMM_OFF, BSD_COMM_LEN);
        const sec = bsdDv.getBigUint64(BSD_START_SEC_OFF, true);
        const usec = bsdDv.getBigUint64(BSD_START_USEC_OFF, true);
        return { pid, ppid, startTimeUs: toMicrosString(sec, usec), name, ...(status === MAC_SZOMB ? { zombie: true } : {}) };
      },

      readUniqInfo(pid: number) {
        if (!isValidPid(pid)) return null;
        const ret = lib.symbols.proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0n, ptr(uniqBuf), uniqBuf.byteLength);
        if (ret < UNIQ_SIZE) return null;
        const uniqueId = uniqDv.getBigUint64(UNIQ_ID_OFF, true);
        const parentUniqueId = uniqDv.getBigUint64(UNIQ_PARENT_ID_OFF, true);
        if (uniqueId === 0n) return null;
        return { uniqueId: uniqueId.toString(), parentUniqueId: parentUniqueId.toString() };
      },

      readKinfoProc(pid: number) {
        if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2_147_483_647) return null;
        mib[3] = pid;
        kinfoLen[0] = BigInt(KINFO_SIZE);
        const rc = lib.symbols.sysctl(ptr(mib), 4, ptr(kinfoBuf), ptr(kinfoLen), null, 0n);
        if (rc !== 0 || kinfoLen[0]! < BigInt(KINFO_SIZE)) return null;
        const reportedPid = kinfoDv.getInt32(KINFO_PID_OFF, true);
        if (reportedPid !== pid) return null;
        const stat = kinfoBuf[KINFO_STAT_OFF] ?? 0;
        const ppid = kinfoDv.getInt32(KINFO_PPID_OFF, true);
        const sec = kinfoDv.getBigInt64(KINFO_START_SEC_OFF, true);
        const usec = BigInt(kinfoDv.getInt32(KINFO_START_USEC_OFF, true));
        const name = readCString(kinfoBuf, KINFO_COMM_OFF, KINFO_COMM_LEN);
        return { pid, ppid, startTimeUs: toMicrosString(sec, usec), name, ...(stat === MAC_SZOMB ? { zombie: true } : {}) };
      },

      readMemoryBytes(pid: number) {
        if (!isValidPid(pid)) return null;
        const rc = lib.symbols.proc_pid_rusage(pid, RUSAGE_INFO_V4, ptr(rusageBuf));
        if (rc === 0) {
          const footprint = Number(rusageDv.getBigUint64(RUSAGE_PHYS_FOOTPRINT_OFF, true));
          if (Number.isSafeInteger(footprint) && footprint >= 0) return footprint;
        }
        const ret = lib.symbols.proc_pidinfo(pid, PROC_PIDTASKINFO, 0n, ptr(taskBuf), taskBuf.byteLength);
        if (ret >= TASK_SIZE) {
          const res = Number(taskDv.getBigUint64(TASK_RESIDENT_OFF, true));
          if (Number.isSafeInteger(res) && res >= 0) return res;
        }
        return null;
      },

      readBootSessionUuid() {
        bootUuidLen[0] = BigInt(bootUuidBuf.byteLength);
        const rc = lib.symbols.sysctlbyname(ptr(bootUuidKey), ptr(bootUuidBuf), ptr(bootUuidLen), null, 0n);
        if (rc !== 0) return null;
        const n = Number(bootUuidLen[0]);
        if (!Number.isSafeInteger(n) || n <= 1 || n > bootUuidBuf.byteLength) return null;
        const value = readCString(bootUuidBuf, 0, n).trim();
        return value.length > 0 ? value : null;
      },
    };
    return cachedMacLib;
  } catch {
    cachedMacLib = null;
    return null;
  }
}

/** PT2, PT16: probes whether private XNU flavor 17 (`PROC_PIDUNIQIDENTIFIERINFO`) answers on this Mac. */
export function probeMacFlavor17(
  lib: MacLibSystem | null = bindMacLibSystem(),
  selfPid: number = process.pid,
): boolean {
  if (lib === null) return false;
  const info = lib.readUniqInfo(selfPid);
  return info !== null && info.uniqueId !== "0";
}

/**
 * PT7: reads live physical memory footprint (`ri_phys_footprint`, falling back to `pti_resident_size`)
 * for one tracked macOS PID (~0.5 µs/PID, excluding clean shared binary/dyld pages).
 */
export function readMacMemoryBytes(pid: number, lib: MacLibSystem | null = bindMacLibSystem()): number | null {
  if (lib === null || !isValidPid(pid)) return null;
  return lib.readMemoryBytes?.(pid) ?? null;
}

/**
 * PT2: reads one process's identity on macOS (combining `PROC_PIDTBSDINFO` / `sysctl KERN_PROC_PID`
 * with flavor 17 `p_uniqueid` / `p_puniqueid` when enabled).
 */
export function readMacProcess(
  pid: number,
  useFlavor17: boolean,
  lib: MacLibSystem | null = bindMacLibSystem(),
): MacProcessSnapshotEntry | null {
  if (lib === null || !isValidPid(pid)) return null;
  const base = lib.readBsdInfo(pid) ?? lib.readKinfoProc(pid);
  if (base === null) return null;
  const uniq = useFlavor17 ? lib.readUniqInfo(pid) : null;
  return {
    pid: base.pid,
    ppid: base.ppid,
    startTime: base.startTimeUs,
    name: base.name,
    ...(base.zombie ? { zombie: true } : {}),
    ...(uniq !== null ? { uniqueId: uniq.uniqueId, parentUniqueId: uniq.parentUniqueId } : {}),
  };
}

/**
 * PT2: full-machine process snapshot on macOS (~0.5 ms median for ~950 processes).
 * Reads `PROC_PIDTBSDINFO` + flavor 17 (when active) for all valid PIDs.
 */
export function snapshotMacProcesses(
  useFlavor17: boolean,
  lib: MacLibSystem | null = bindMacLibSystem(),
): MacProcessSnapshotEntry[] {
  if (lib === null) return [];
  const pids = lib.listAllPids();
  const out: MacProcessSnapshotEntry[] = [];
  for (const pid of pids) {
    const base = lib.readBsdInfo(pid);
    if (base === null) continue;
    const uniq = useFlavor17 ? lib.readUniqInfo(pid) : null;
    out.push({
      pid: base.pid,
      ppid: base.ppid,
      startTime: base.startTimeUs,
      name: base.name,
      ...(base.zombie ? { zombie: true } : {}),
      ...(uniq !== null ? { uniqueId: uniq.uniqueId, parentUniqueId: uniq.parentUniqueId } : {}),
    });
  }
  return out;
}

/**
 * PT2, PT3, PT12: traverses ancestor PIDs up to PID 1 using `sysctl KERN_PROC_PID` so root-owned
 * ancestors (`launchd`, `sudo`, `sshd`) are never missed when `PROC_PIDTBSDINFO` returns 0.
 */
export function readMacAncestors(
  startPid: number = process.pid,
  lib: MacLibSystem | null = bindMacLibSystem(),
): Set<number> {
  const ancestors = new Set<number>();
  if (lib === null) return ancestors;
  let current = startPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
    const info = lib.readKinfoProc(current);
    if (info === null) break;
    const parent = info.ppid;
    if (parent <= 0 || parent === current || ancestors.has(parent)) break;
    ancestors.add(parent);
    if (parent === 1) break;
    current = parent;
  }
  return ancestors;
}

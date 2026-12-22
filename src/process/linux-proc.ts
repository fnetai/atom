// PT2: Linux `/proc` process snapshot, ancestor traversal, and positive per-tree attribution
// (`HOME=<running>/<folder-id>` or `cwd` inside `<running>/<folder-id>`) for adopted children.

import {
  closeSync,
  constants as fsConstants,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
} from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { parseProcStat } from "./linux-reaper";
import { isValidPid, MAX_PID } from "./spawn";

const MAX_ENVIRON_BYTES = 65_536;
const MAX_ANCESTOR_HOPS = 256;
const MAX_PID_SCAN = 32_768;

export interface LinuxProcessSnapshotEntry {
  pid: number;
  ppid: number;
  /** Field 22 `starttime` in kernel clock ticks as a canonical unsigned decimal string. */
  startTime: string;
  name: string;
  /** Field 24 `rss * pageSize` fallback bytes when `/proc/<pid>/smaps_rollup` is unavailable. */
  rssBytes?: number;
}

const DEFAULT_LINUX_PAGE_SIZE = 4096;
const AT_PAGESZ = 6n;
let cachedLinuxPageSize: number | undefined;

/**
 * PT7: reads the kernel page size from `/proc/self/auxv` (`AT_PAGESZ`, works in distroless
 * containers without spawning `getconf`), falling back to 4096 bytes.
 */
export function parseLinuxAuxvPageSize(auxv: Uint8Array, wordBytes: 4 | 8 = process.arch === "arm" || process.arch === "ia32" ? 4 : 8): number | null {
  const entryBytes = wordBytes * 2;
  if (auxv.byteLength < entryBytes) return null;
  const dv = new DataView(auxv.buffer, auxv.byteOffset, auxv.byteLength);
  for (let off = 0; off + entryBytes <= auxv.byteLength; off += entryBytes) {
    const type = wordBytes === 8 ? dv.getBigUint64(off, true) : BigInt(dv.getUint32(off, true));
    const val = wordBytes === 8 ? dv.getBigUint64(off + wordBytes, true) : BigInt(dv.getUint32(off + wordBytes, true));
    if (type === AT_PAGESZ) {
      const n = Number(val);
      return Number.isSafeInteger(n) && n >= 4096 && n <= 65_536 && (n & (n - 1)) === 0 ? n : null;
    }
    if (type === 0n) break;
  }
  return null;
}

export function readLinuxPageSize(): number {
  if (cachedLinuxPageSize !== undefined) return cachedLinuxPageSize;
  try {
    const parsed = parseLinuxAuxvPageSize(readFileSync("/proc/self/auxv"));
    cachedLinuxPageSize = parsed ?? DEFAULT_LINUX_PAGE_SIZE;
  } catch {
    cachedLinuxPageSize = DEFAULT_LINUX_PAGE_SIZE;
  }
  return cachedLinuxPageSize;
}

/**
 * PT7: parses `Pss:` (in KiB) from `/proc/<pid>/smaps_rollup` into bytes.
 * Returns `null` if the line is missing or malformed.
 */
export function parseSmapsRollupPss(text: string): number | null {
  const match = /^Pss:[ \t]+(\d{1,16})[ \t]+kB[ \t]*$/m.exec(text);
  if (match === null) return null;
  const kb = Number(match[1]);
  if (!Number.isSafeInteger(kb) || kb < 0) return null;
  const bytes = kb * 1024;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/**
 * PT7: reads live proportional resident memory (`Pss` from `/proc/<pid>/smaps_rollup`) for one
 * tracked Linux PID so shared binary/library pages are not overcounted across a tree of Bun
 * processes; falls back to `/proc/<pid>/stat` `rss * pageSize` on kernels < 4.14 or when
 * `smaps_rollup` cannot be read.
 */
export function readLinuxMemoryBytes(pid: number, fallbackRssBytes?: number): number | null {
  if (!isValidPid(pid)) return null;
  try {
    const pss = parseSmapsRollupPss(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    if (pss !== null) return pss;
  } catch {
    // Kernel < 4.14, EACCES, or process exited concurrently -> fall back below.
  }
  if (fallbackRssBytes !== undefined && Number.isSafeInteger(fallbackRssBytes) && fallbackRssBytes >= 0) {
    return fallbackRssBytes;
  }
  try {
    const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (parsed === null || parsed.pid !== pid || parsed.rssPages === undefined) return null;
    if (parsed.state === "Z" || parsed.state === "X" || parsed.state === "x") return null;
    const bytes = parsed.rssPages * readLinuxPageSize();
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * PT2: reads one live process entry from `/proc/<pid>/stat` via `lastIndexOf(")")`.
 * Excludes zombie (`Z`) and dead (`X`/`x`) tasks so dead processes never inflate live tree counts.
 */
export function readLinuxProcess(pid: number): LinuxProcessSnapshotEntry | null {
  if (!isValidPid(pid)) return null;
  try {
    const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (parsed === null || parsed.pid !== pid) return null;
    if (parsed.state === "Z" || parsed.state === "X" || parsed.state === "x") return null;
    const rssBytes =
      parsed.rssPages !== undefined && Number.isSafeInteger(parsed.rssPages * readLinuxPageSize())
        ? parsed.rssPages * readLinuxPageSize()
        : undefined;
    return {
      pid: parsed.pid,
      ppid: parsed.ppid,
      startTime: parsed.startTimeTicks,
      name: parsed.comm,
      ...(rssBytes !== undefined ? { rssBytes } : {}),
    };
  } catch {
    return null;
  }
}

/** PT2: snapshots valid live processes from `/proc/<pid>/stat` (bounded by `MAX_PID_SCAN`). */
export function snapshotLinuxProcesses(): LinuxProcessSnapshotEntry[] {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const out: LinuxProcessSnapshotEntry[] = [];
  for (const name of entries) {
    if (out.length >= MAX_PID_SCAN) break;
    if (!/^\d{1,10}$/.test(name)) continue;
    const pid = Number(name);
    if (!isValidPid(pid)) continue;
    const info = readLinuxProcess(pid);
    if (info !== null) out.push(info);
  }
  return out;
}

/** PT2, PT3, PT12: traverses ancestor PIDs up to PID 1 on Linux via `/proc/<pid>/stat`. */
export function readLinuxAncestors(startPid: number = process.pid): Set<number> {
  const ancestors = new Set<number>();
  let current = startPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
    if (!Number.isSafeInteger(current) || current < 1 || current > MAX_PID) break;
    let parsed = null;
    try {
      parsed = parseProcStat(readFileSync(`/proc/${current}/stat`, "utf8"));
    } catch {
      break;
    }
    if (parsed === null || parsed.pid !== current) break;
    const parent = parsed.ppid;
    if (parent <= 0 || parent === current || ancestors.has(parent)) break;
    ancestors.add(parent);
    if (parent === 1) break;
    current = parent;
  }
  return ancestors;
}

/** Reads `/proc/<pid>/environ` bounded to `MAX_ENVIRON_BYTES` (64 KiB) and extracts `HOME`. */
export function readLinuxEnvironHome(pid: number): string | null {
  if (!isValidPid(pid)) return null;
  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(`/proc/${pid}/environ`, flags);
    const buf = Buffer.allocUnsafe(MAX_ENVIRON_BYTES);
    let total = 0;
    while (total < MAX_ENVIRON_BYTES) {
      const n = readSync(fd, buf, total, MAX_ENVIRON_BYTES - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total === 0) return null;
    const truncated = total === MAX_ENVIRON_BYTES && buf[total - 1] !== 0;
    const entries = buf.subarray(0, total).toString("utf8").split("\0");
    if (truncated) entries.pop();
    for (const entry of entries) {
      if (entry.startsWith("HOME=")) {
        const val = entry.slice(5);
        return val.length > 0 ? val : null;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Reads `/proc/<pid>/cwd` symlink target if accessible. */
export function readLinuxCwd(pid: number): string | null {
  if (!isValidPid(pid)) return null;
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

/**
 * PT2: checks whether a Linux adopted child (`PPid === selfPid`, not in `directPids`, not already
 * in a tracked tree) positively belongs to one of the active flow trees via:
 * 1. `/proc/<pid>/environ` containing an absolute `HOME=<folder>` matching that tree's exact F5 folder, OR
 * 2. `/proc/<pid>/cwd` resolving to `<folder>` or strictly inside `<folder>/...`.
 *
 * Returns the matched tree's `recordId`, or `null` if unattributed (must stay an unattributed
 * orphan handled safely by PT14, never cross-attributed to a sibling flow!).
 */
export function attributeLinuxAdoptedChild(
  pid: number,
  folderToTreeId: ReadonlyMap<string, string>,
  readHome: (pid: number) => string | null = readLinuxEnvironHome,
  readCwd: (pid: number) => string | null = readLinuxCwd,
): string | null {
  if (!isValidPid(pid) || folderToTreeId.size === 0) return null;

  const home = readHome(pid);
  if (home !== null && isAbsolute(home)) {
    const resolvedHome = resolve(home);
    if (resolvedHome !== sep) {
      const matched = folderToTreeId.get(resolvedHome);
      if (matched !== undefined) return matched;
    }
  }

  const cwd = readCwd(pid);
  if (cwd !== null && isAbsolute(cwd)) {
    const resolvedCwd = resolve(cwd);
    if (resolvedCwd !== sep) {
      for (const [folder, treeId] of folderToTreeId) {
        if (!isAbsolute(folder) || folder === sep) continue;
        if (resolvedCwd === folder || resolvedCwd.startsWith(`${folder}${sep}`)) {
          return treeId;
        }
      }
    }
  }

  return null;
}

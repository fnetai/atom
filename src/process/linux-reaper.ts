// PT14 (closes #272): Linux orphan adoption (`PR_SET_CHILD_SUBREAPER` / container PID 1) and
// targeted main-thread zombie reaper. Never calls `waitpid(-1, ...)` so Bun's own `Bun.spawn`
// child tracking (PT13 `directPids`) and blocking `Bun.spawnSync` are never interfered with.

import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import type { Log } from "../server/serve";
import { isDirectChild, isValidPid } from "./spawn";

export const PR_SET_CHILD_SUBREAPER = 36;
export const PR_GET_CHILD_SUBREAPER = 37;
export const WNOHANG = 1;

/** PT14: minimum interval between main-thread reaper sweeps to prevent `/proc` scan storms. */
export const REAP_THROTTLE_MS = 100;
/** PT14: minimum interval when falling back to full `/proc` scans (`CONFIG_PROC_CHILDREN` absent). */
export const FALLBACK_SCAN_THROTTLE_MS = 1_000;
/** PT14: cap on candidate PIDs inspected per synchronous sweep pass so bursts yield across ticks. */
export const MAX_CANDIDATES_PER_SWEEP = 512;
/** PT14, DI14: conditional `unref()` sweep interval armed ONLY while live unattributed orphans exist. */
export const ORPHAN_SWEEP_MS = 10_000;
/** PT14: cap on tracked unique live-orphan keys `(pid:startTime)` for once-only logging. */
export const MAX_SEEN_ORPHANS = 256;
/** PT14, DI5: matches `POOL_LOG_WINDOW_MS` / `POOL_LOG_MAX_PER_WINDOW` for orphan log rate limiting. */
export const ORPHAN_LOG_WINDOW_MS = 60_000;
export const ORPHAN_LOG_MAX_PER_WINDOW = 30;
/** PT1, PT14: maximum UTF-8 byte length of a sanitized process basename. */
export const MAX_PROCESS_NAME_BYTES = 64;

export type LinuxTrackingMode = "linux.subreaper" | "linux.pid1" | "linux.pid_starttime";
export type LinuxDegradedDetail = "subreaper_unavailable" | "waitpid_unavailable";

export interface ProcStatInfo {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  startTimeTicks: string;
  /** Field 24 `rss` in pages when present (used as fallback when `/proc/<pid>/smaps_rollup` is unavailable). */
  rssPages?: number;
}

export interface ProcStatusInfo {
  name: string;
  state: string;
  ppid: number;
}

export interface LinuxLibc {
  waitpidNoHang(pid: number): number;
  setChildSubreaper(enable: 0 | 1): number;
  getChildSubreaper(): number | null;
}

export interface LinuxProcFs {
  /** Reads `/proc/self/task/<tid>/children`; throws or returns `null` when `CONFIG_PROC_CHILDREN` is absent. */
  listDirectChildren(): number[] | null;
  /** Fallback when `CONFIG_PROC_CHILDREN` is absent: scans `/proc/<pid>/status` for `PPid === selfPid`. */
  scanChildrenByStatus(selfPid: number): number[];
  readStat(pid: number): ProcStatInfo | null;
  readStatus(pid: number): ProcStatusInfo | null;
}

export interface LinuxReaperOptions {
  log?: Log;
  now?: () => number;
  platform?: NodeJS.Platform;
  selfPid?: number;
  throttleMs?: number;
  fallbackThrottleMs?: number;
  maxCandidatesPerSweep?: number;
  orphanSweepMs?: number;
  /** Override direct-child check in tests (defaults to `PT13` `isDirectChild`). */
  isDirect?: (pid: number) => boolean;
  /** Hook for `PT2` (PR c) so live descendants belonging to a tracked flow tree are not logged as unattributed orphans. */
  isTrackedDescendant?: (pid: number) => boolean;
  /** Injectable libc adapter for cross-platform unit tests. */
  libc?: LinuxLibc | null;
  /** Injectable `/proc` adapter for cross-platform unit tests. */
  procFs?: LinuxProcFs;
  /** Disable `process.on("SIGCHLD")` listener in unit tests. */
  listenSigchld?: boolean;
}

export interface SweepResult {
  reaped: number;
  liveOrphans: number;
  throttled: boolean;
}

export interface LinuxReaper {
  readonly active: boolean;
  readonly mode: LinuxTrackingMode | null;
  readonly degraded: boolean;
  readonly detail?: LinuxDegradedDetail;
  /** Requests a throttled targeted sweep (coalesces into a trailing timer if inside the 100 ms window). */
  trigger(): void;
  /** Runs a synchronous targeted sweep on the main JS thread (`force: true` bypasses the 100 ms throttle). */
  sweep(opts?: { force?: boolean }): SweepResult;
  /** Whether the conditional 10 s orphan-sweep timer is currently armed (for `DI14` tests). */
  hasOrphanTimer(): boolean;
  /** Whether a trailing throttle timer is currently armed (for `DI14` tests). */
  hasThrottleTimer(): boolean;
  /** Disarms all timers, detaches `SIGCHLD`, and runs one final synchronous sweep. */
  stop(): void;
}

// ASCII C0/DEL + C1 control chars (U+0080-U+009F incl. 8-bit CSI U+009B) + Unicode line/paragraph
// separators (U+2028/U+2029) + Unicode BiDi overrides/isolates/marks.
const UNSAFE_NAME_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const TICKS_RE = /^\d{1,20}$/;

/**
 * PT1, PT14: strips control and BiDi override characters and truncates cleanly at <= 64 UTF-8 bytes
 * without splitting multi-byte code points.
 */
export function sanitizeProcessName(raw: string): string {
  const cleaned = raw.replace(UNSAFE_NAME_RE, "").trim();
  if (cleaned.length === 0) return "unknown";
  let out = "";
  let bytes = 0;
  for (const ch of cleaned) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > MAX_PROCESS_NAME_BYTES) break;
    out += ch;
    bytes += len;
  }
  const final = out.trim();
  return final.length > 0 ? final : "unknown";
}

/**
 * PT2, PT14: parses `/proc/<pid>/stat` using `lastIndexOf(")")` so a process `comm` containing
 * spaces, `(`, `)`, or newlines can never spoof `state`, `ppid`, or field 22 `starttime`.
 */
export function parseProcStat(content: string): ProcStatInfo | null {
  const open = content.indexOf("(");
  const close = content.lastIndexOf(")");
  if (open <= 0 || close <= open) return null;
  const pidStr = content.slice(0, open).trim();
  if (!/^\d{1,10}$/.test(pidStr)) return null;
  const pid = Number(pidStr);
  if (!Number.isSafeInteger(pid) || pid < 1) return null;

  const comm = content.slice(open + 1, close);
  const rest = content.slice(close + 1).trim();
  if (rest.length === 0) return null;
  const fields = rest.split(/\s+/);
  // After `(comm)`: fields[0] = field 3 (state), fields[1] = field 4 (ppid), fields[19] = field 22 (starttime).
  if (fields.length < 20) return null;
  const state = fields[0]!;
  const ppidStr = fields[1]!;
  const startTimeTicks = fields[19]!;
  if (state.length !== 1) return null;
  if (!/^\d{1,10}$/.test(ppidStr)) return null;
  if (!TICKS_RE.test(startTimeTicks)) return null;
  const ppid = Number(ppidStr);
  if (!Number.isSafeInteger(ppid) || ppid < 0) return null;
  let rssPages: number | undefined;
  if (fields.length >= 22) {
    const rssStr = fields[21]!;
    if (/^\d{1,20}$/.test(rssStr)) {
      const parsedRss = Number(rssStr);
      if (Number.isSafeInteger(parsedRss) && parsedRss >= 0) rssPages = parsedRss;
    }
  }
  return rssPages !== undefined
    ? { pid, comm, state, ppid, startTimeTicks, rssPages }
    : { pid, comm, state, ppid, startTimeTicks };
}

/**
 * PT14: parses `/proc/<pid>/status` (`Name:`, `State: Z (zombie)`, `PPid:`).
 */
export function parseProcStatus(content: string): ProcStatusInfo | null {
  const nameMatch = /^Name:\t([^\n]*)/m.exec(content);
  const stateMatch = /^State:\t(\S)/m.exec(content);
  const ppidMatch = /^PPid:\t(\d{1,10})[ \t]*$/m.exec(content);
  if (!stateMatch || !ppidMatch) return null;
  const ppid = Number(ppidMatch[1]);
  if (!Number.isSafeInteger(ppid) || ppid < 0) return null;
  return {
    name: nameMatch?.[1] ?? "",
    state: stateMatch[1]!,
    ppid,
  };
}

let cachedLibc: LinuxLibc | null | undefined;
const subreaperState = new WeakMap<LinuxLibc, { count: number; prior: number | null }>();

function linuxLibcCandidates(): string[] {
  if (process.arch === "arm64") {
    return ["libc.so.6", "libc.musl-aarch64.so.1", "/lib/ld-musl-aarch64.so.1"];
  }
  if (process.arch === "x64") {
    return ["libc.so.6", "libc.musl-x86_64.so.1", "/lib/ld-musl-x86_64.so.1"];
  }
  return ["libc.so.6"];
}

/**
 * PT14, PT16: lazily binds Linux `waitpid` and `prctl` via `bun:ffi`, probing glibc (`libc.so.6`)
 * and musl sonames. Returns `null` on non-Linux or when no compatible libc can be opened.
 */
export function bindLinuxLibc(platform: NodeJS.Platform = process.platform): LinuxLibc | null {
  if (platform !== "linux") return null;
  if (cachedLibc !== undefined) return cachedLibc;

  const statusBuf = new Int32Array(1);
  const subreaperBuf = new Int32Array(1);

  for (const soname of linuxLibcCandidates()) {
    try {
      const lib = dlopen(soname, {
        waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      });
      cachedLibc = {
        waitpidNoHang(pid: number): number {
          // PT14 hard invariant: NEVER call waitpid(-1) or any invalid PID.
          if (!isValidPid(pid)) return -1;
          statusBuf[0] = 0;
          return lib.symbols.waitpid(pid, ptr(statusBuf), WNOHANG);
        },
        setChildSubreaper(enable: 0 | 1): number {
          return lib.symbols.prctl(PR_SET_CHILD_SUBREAPER, BigInt(enable), 0n, 0n, 0n);
        },
        getChildSubreaper(): number | null {
          subreaperBuf[0] = 0;
          const r = lib.symbols.prctl(PR_GET_CHILD_SUBREAPER, BigInt(ptr(subreaperBuf)), 0n, 0n, 0n);
          return r === 0 ? (subreaperBuf[0] ?? 0) : null;
        },
      };
      return cachedLibc;
    } catch {
      // Try next candidate soname.
    }
  }
  cachedLibc = null;
  return null;
}

/** Real Linux `/proc` adapter used in production. */
export function createLinuxProcFs(): LinuxProcFs {
  return {
    listDirectChildren(): number[] | null {
      let tids: string[];
      try {
        tids = readdirSync("/proc/self/task");
      } catch {
        return null;
      }
      const out = new Set<number>();
      let readAny = false;
      for (const tid of tids) {
        if (!/^\d+$/.test(tid)) continue;
        try {
          const txt = readFileSync(`/proc/self/task/${tid}/children`, "utf8").trim();
          readAny = true;
          if (!txt) continue;
          for (const tok of txt.split(/\s+/)) {
            const p = Number(tok);
            if (isValidPid(p)) out.add(p);
          }
        } catch {
          // Thread exited concurrently or CONFIG_PROC_CHILDREN is absent.
          continue;
        }
      }
      return readAny ? [...out] : null;
    },

    scanChildrenByStatus(selfPid: number): number[] {
      const out: number[] = [];
      let entries: string[];
      try {
        entries = readdirSync("/proc");
      } catch {
        return out;
      }
      for (const name of entries) {
        if (!/^\d{1,10}$/.test(name)) continue;
        const pid = Number(name);
        if (!isValidPid(pid) || pid === selfPid) continue;
        const st = this.readStatus(pid);
        if (st !== null && st.ppid === selfPid) out.push(pid);
      }
      return out;
    },

    readStat(pid: number): ProcStatInfo | null {
      if (!isValidPid(pid)) return null;
      try {
        const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
        return parsed !== null && parsed.pid === pid ? parsed : null;
      } catch {
        return null;
      }
    },

    readStatus(pid: number): ProcStatusInfo | null {
      if (!isValidPid(pid)) return null;
      try {
        return parseProcStatus(readFileSync(`/proc/${pid}/status`, "utf8"));
      } catch {
        return null;
      }
    },
  };
}

function noopReaper(
  mode: LinuxTrackingMode | null,
  degraded: boolean,
  detail?: LinuxDegradedDetail,
): LinuxReaper {
  return {
    active: false,
    mode,
    degraded,
    ...(detail !== undefined ? { detail } : {}),
    trigger() {},
    sweep() {
      return { reaped: 0, liveOrphans: 0, throttled: false };
    },
    hasOrphanTimer() {
      return false;
    },
    hasThrottleTimer() {
      return false;
    },
    stop() {},
  };
}

/**
 * PT14 (closes #272): opens the Linux subreaper and targeted main-thread zombie reaper.
 * On non-Linux, returns a zero-cost no-op handle.
 * On Linux, binds `waitpid` unconditionally (degrading even at PID 1 if `dlopen` fails), enables
 * `PR_SET_CHILD_SUBREAPER` when `selfPid !== 1`, and reaps confirmed non-direct `Z` children
 * strictly on the main JS thread without ever calling `waitpid(-1)`.
 */
export function openLinuxReaper(options: LinuxReaperOptions = {}): LinuxReaper {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return noopReaper(null, false);

  const selfPid = options.selfPid ?? process.pid;
  const now = options.now ?? (() => Date.now());
  const throttleMs = options.throttleMs ?? REAP_THROTTLE_MS;
  const fallbackThrottleMs = options.fallbackThrottleMs ?? Math.max(throttleMs, FALLBACK_SCAN_THROTTLE_MS);
  const maxCandidates = options.maxCandidatesPerSweep ?? MAX_CANDIDATES_PER_SWEEP;
  const orphanSweepMs = options.orphanSweepMs ?? ORPHAN_SWEEP_MS;
  const checkDirect = options.isDirect ?? isDirectChild;
  const checkTracked = options.isTrackedDescendant;
  const procFs = options.procFs ?? createLinuxProcFs();
  const libc = options.libc !== undefined ? options.libc : bindLinuxLibc(platform);

  // PT14: waitpid FFI binding is required even when PID 1; degrade cleanly if unavailable.
  if (libc === null) {
    options.log?.error("process tracking: Linux waitpid unavailable; falling back to pid + start time");
    return noopReaper("linux.pid_starttime", true, "waitpid_unavailable");
  }
  const boundLibc: LinuxLibc = libc;

  let mode: LinuxTrackingMode;
  let holdsSubreaperRef = false;
  if (selfPid === 1) {
    mode = "linux.pid1";
  } else {
    const existing = subreaperState.get(boundLibc);
    const prior = existing && existing.count > 0 ? existing.prior : boundLibc.getChildSubreaper();
    const r = boundLibc.setChildSubreaper(1);
    if (r !== 0) {
      options.log?.error("process tracking: Linux subreaper unavailable; falling back to pid + start time");
      return noopReaper("linux.pid_starttime", true, "subreaper_unavailable");
    }
    if (existing && existing.count > 0) {
      existing.count++;
    } else {
      subreaperState.set(boundLibc, { count: 1, prior });
    }
    holdsSubreaperRef = true;
    mode = "linux.subreaper";
  }

  let stopped = false;
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  let activeThrottleMs = throttleMs;
  let scanCursor = 0;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let orphanTimer: ReturnType<typeof setInterval> | null = null;

  // Bounded FIFO seen-set (MAX_SEEN_ORPHANS = 256) + rate-limited orphan log window.
  const seenOrphans = new Set<string>();
  let logWindowStart = now();
  let logWindowCount = 0;

  function logLiveOrphanOnce(key: string, rawName: string): void {
    if (seenOrphans.has(key)) return;
    if (seenOrphans.size >= MAX_SEEN_ORPHANS) {
      const oldest = seenOrphans.values().next().value;
      if (oldest !== undefined) seenOrphans.delete(oldest);
    }
    seenOrphans.add(key);

    if (options.log === undefined) return;
    const t = now();
    if (t < logWindowStart || t - logWindowStart >= ORPHAN_LOG_WINDOW_MS) {
      logWindowStart = t;
      logWindowCount = 0;
    }
    if (logWindowCount >= ORPHAN_LOG_MAX_PER_WINDOW) return;
    logWindowCount++;
    try {
      options.log.info(`adopted orphan process observed: ${sanitizeProcessName(rawName)}`);
    } catch {
      // Never let a logging failure interfere with reaping.
    }
  }

  function disarmOrphanTimer(): void {
    if (orphanTimer !== null) {
      clearInterval(orphanTimer);
      orphanTimer = null;
    }
  }

  function scheduleTrailing(waitMs: number): void {
    if (stopped || throttleTimer !== null) return;
    const bounded = Math.max(1, Math.min(waitMs, activeThrottleMs));
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      if (!stopped) sweep({ force: true });
    }, bounded);
    throttleTimer.unref();
  }

  function syncOrphanTimer(liveOrphans: number): void {
    if (stopped || liveOrphans === 0) {
      disarmOrphanTimer();
      return;
    }
    if (orphanTimer === null) {
      orphanTimer = setInterval(() => {
        if (stopped) {
          disarmOrphanTimer();
          return;
        }
        sweep({ force: true });
      }, orphanSweepMs);
      orphanTimer.unref();
    }
  }

  function sweep(opts?: { force?: boolean }): SweepResult {
    const force = opts?.force === true;
    const t = now();
    if (!force && t >= lastSweepAt && t - lastSweepAt < activeThrottleMs) {
      return { reaped: 0, liveOrphans: 0, throttled: true };
    }
    lastSweepAt = t;
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }

    const directList = procFs.listDirectChildren();
    let candidates: number[];
    if (directList !== null) {
      candidates = directList;
      activeThrottleMs = throttleMs;
    } else {
      candidates = procFs.scanChildrenByStatus(selfPid);
      activeThrottleMs = fallbackThrottleMs;
    }
    let reaped = 0;
    let liveOrphans = 0;
    const limit = Math.min(candidates.length, maxCandidates);
    const truncated = candidates.length > maxCandidates;
    const start = truncated ? scanCursor % candidates.length : 0;

    for (let offset = 0; offset < limit; offset++) {
      const pid = candidates[(start + offset) % candidates.length]!;
      if (!isValidPid(pid) || pid === selfPid) continue;
      if (checkDirect(pid)) continue;

      const stat = procFs.readStat(pid);
      let ppid: number;
      let state: string;
      let comm: string;
      let startKey: string;

      if (stat !== null) {
        ppid = stat.ppid;
        state = stat.state;
        comm = stat.comm;
        startKey = `${pid}:${stat.startTimeTicks}`;
      } else {
        const status = procFs.readStatus(pid);
        if (status === null) continue;
        ppid = status.ppid;
        state = status.state;
        comm = status.name;
        startKey = `${pid}:status`;
      }

      if (ppid !== selfPid) continue;

      if (state === "Z") {
        // Re-check directPids right before targeted waitpid (never waitpid(-1)).
        if (checkDirect(pid)) continue;
        const r = boundLibc.waitpidNoHang(pid);
        if (r === pid) {
          reaped++;
          seenOrphans.delete(startKey);
        }
      } else {
        // Alive adopted child: NEVER signal it! Track only unattributed non-tree orphans.
        if (checkTracked?.(pid)) continue;
        liveOrphans++;
        logLiveOrphanOnce(startKey, comm);
      }
    }

    // Advance cursor across truncated passes so zombies past `maxCandidates` are never starved;
    // only re-arm the fast trailing timer when reaping made progress (`reaped > 0`), so steady-state
    // live orphans fall back to the 10 s `orphanTimer` instead of spinning at 10 Hz.
    scanCursor = truncated ? (start + limit) % candidates.length : 0;
    lastSweepAt = now();
    syncOrphanTimer(liveOrphans);
    if (truncated && reaped > 0 && !stopped) scheduleTrailing(activeThrottleMs);
    return { reaped, liveOrphans, throttled: false };
  }

  function trigger(): void {
    if (stopped) return;
    const t = now();
    const elapsed = t - lastSweepAt;
    if (elapsed < 0 || elapsed >= activeThrottleMs) {
      sweep({ force: true });
      return;
    }
    scheduleTrailing(activeThrottleMs - elapsed);
  }

  const listenSigchld = options.listenSigchld !== false && platform === process.platform;
  const onSigchld = () => {
    trigger();
  };
  if (listenSigchld) {
    process.on("SIGCHLD", onSigchld);
  }

  return {
    active: true,
    mode,
    degraded: false,
    trigger,
    sweep,
    hasOrphanTimer() {
      return orphanTimer !== null;
    },
    hasThrottleTimer() {
      return throttleTimer !== null;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (listenSigchld) {
        process.off("SIGCHLD", onSigchld);
      }
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      disarmOrphanTimer();
      if (holdsSubreaperRef) {
        holdsSubreaperRef = false;
        const state = subreaperState.get(boundLibc);
        if (state && state.count > 0) {
          state.count--;
          if (state.count === 0) {
            subreaperState.delete(boundLibc);
            if (state.prior === 0) {
              // Stop future adoptions first; already-adopted children remain ours until reaped below.
              boundLibc.setChildSubreaper(0);
            }
          }
        }
      }
      sweep({ force: true });
    },
  };
}

// PT3: ordered whole-tree termination after F6's clean end or root self-exit (and shared safe
// verify-and-signal primitives reused by PT12 crash-leftover recovery).
//
// Hard safety invariants:
// - Never signals any PID outside `2..INT32_MAX` (`isValidPid`), `process.pid`, or any ancestor
//   (macOS `sysctl KERN_PROC_PID`, Linux `/proc/<pid>/stat`).
// - Never sends `-pid` to a descendant (always targets individual verified PIDs).
// - Re-verifies exact process identity (`(pid, startTime)` + macOS flavor 17 `uniqueId`) right
//   before every `SIGTERM` and `SIGKILL`, using Linux `pidfd_open` + `pidfd_send_signal` where
//   supported so PID reuse between verify and signal cannot hit an unrelated process.

import { dlopen, FFIType } from "bun:ffi";
import type { Log } from "../server/serve";
import { readLinuxAncestors } from "./linux-proc";
import { readMacAncestors, type MacLibSystem } from "./macos-proc";
import { sanitizeProgramBasename } from "./records";
import { isValidPid } from "./spawn";
import type { ProcessSnapshotRow, TrackedDescendant, TreeFollower } from "./tree";

/** PT3: maximum number of tree-end sweep passes. */
export const TREE_END_PASSES = 3;
/** PT3: maximum `SIGTERM` grace wait per pass (returns early as soon as all exit). */
export const TREE_END_PASS_MS = 1_000;
/** PT3, DI5: total worst-case budget for parallel tree cleanup (`+3 s` once in `DI5` `stopSeconds`). */
export const TREE_END_MS = TREE_END_PASSES * TREE_END_PASS_MS;
/** PT3, DI5: cap on individual stray-survivor error log lines per tree end to prevent daily-log floods. */
export const MAX_STRAY_LOGS_PER_TREE = 16;

// Generic Linux syscall numbers (identical on x86_64 and aarch64).
export const SYS_PIDFD_OPEN = 434;
export const SYS_PIDFD_SEND_SIGNAL = 424;
const SIGTERM_NUM = 15;
const SIGKILL_NUM = 9;
const DEFAULT_POLL_MS = 15;
const MAX_POLL_MS = 100;
const LARGE_SURVIVOR_THRESHOLD = 64;
const KILL_SETTLE_MS = 50;

export type SignalName = "SIGTERM" | "SIGKILL";
export type SignalOutcome = "signalled" | "gone" | "eperm" | "refused";

export interface LinuxPidfd {
  pidfdOpen(pid: number): number;
  pidfdSendSignal(fd: number, sigNum: number): number;
  closeFd(fd: number): void;
}

export interface EndTarget {
  readonly pid: number;
  readonly startTime: string;
  readonly uniqueId?: string;
  readonly name: string;
}

export interface EndTreeOptions {
  recordId: string;
  tree: TreeFollower;
  log?: Log;
  platform?: NodeJS.Platform;
  selfPid?: number;
  passMs?: number;
  maxPasses?: number;
  pollMs?: number;
  readProcess?: (pid: number) => ProcessSnapshotRow | null;
  ancestors?: ReadonlySet<number>;
  pidfd?: LinuxPidfd | null;
  killProcess?: (pid: number, signal: SignalName) => SignalOutcome;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface EndTreeResult {
  readonly stray: number;
  readonly survivors: readonly TrackedDescendant[];
  readonly passes: number;
}

let cachedPidfd: LinuxPidfd | null | undefined;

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
 * PT3: lazily binds Linux `syscall` (`pidfd_open` / `pidfd_send_signal`) and `close` via `bun:ffi`.
 * Returns `null` on non-Linux or when no compatible libc is available (falling back cleanly to
 * verify-then-`kill`).
 */
export function bindLinuxPidfd(platform: NodeJS.Platform = process.platform): LinuxPidfd | null {
  if (platform !== "linux" || process.platform !== "linux") return null;
  if (cachedPidfd !== undefined) return cachedPidfd;

  for (const soname of linuxLibcCandidates()) {
    try {
      const lib = dlopen(soname, {
        syscall: {
          args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64],
          returns: FFIType.i64,
        },
        close: { args: [FFIType.i32], returns: FFIType.i32 },
      });
      cachedPidfd = {
        pidfdOpen(pid: number): number {
          if (!isValidPid(pid)) return -1;
          const fd = Number(lib.symbols.syscall(BigInt(SYS_PIDFD_OPEN), BigInt(pid), 0n, 0n, 0n));
          return Number.isSafeInteger(fd) && fd >= 0 ? fd : -1;
        },
        pidfdSendSignal(fd: number, sigNum: number): number {
          if (!Number.isSafeInteger(fd) || fd < 0) return -1;
          return Number(lib.symbols.syscall(BigInt(SYS_PIDFD_SEND_SIGNAL), BigInt(fd), BigInt(sigNum), 0n, 0n));
        },
        closeFd(fd: number): void {
          if (Number.isSafeInteger(fd) && fd >= 0) {
            lib.symbols.close(fd);
          }
        },
      };
      return cachedPidfd;
    } catch {
      // Try next libc soname.
    }
  }
  cachedPidfd = null;
  return null;
}

function parseStartBigInt(s: string): bigint {
  if (!/^\d{1,20}$/.test(s)) return 0n;
  try {
    return BigInt(s);
  } catch {
    return 0n;
  }
}

/** PT3: orders confirmed targets parent-before-child (ascending start time, tie-broken by PID). */
export function sortParentBeforeChild<T extends Pick<EndTarget, "pid" | "startTime">>(targets: readonly T[]): T[] {
  return [...targets].sort((a, b) => {
    const sa = parseStartBigInt(a.startTime);
    const sb = parseStartBigInt(b.startTime);
    if (sa < sb) return -1;
    if (sa > sb) return 1;
    return a.pid - b.pid;
  });
}

/**
 * PT3, PT12: checks whether a live OS snapshot row still matches the exact recorded process
 * identity (non-zombie, matching `startTime`, and matching macOS flavor 17 `uniqueId` when active).
 */
export function matchesProcessIdentity(
  target: Pick<EndTarget, "pid" | "startTime" | "uniqueId">,
  current: ProcessSnapshotRow | null,
  useFlavor17: boolean,
): boolean {
  if (current === null || current.zombie === true || current.pid !== target.pid) return false;
  if (current.startTime !== target.startTime) return false;
  if (useFlavor17 && target.uniqueId !== undefined && current.uniqueId !== target.uniqueId) return false;
  return true;
}

/** Default OS signal delivery strictly targeting a single positive PID (never `-pid`). */
export function defaultKillProcess(pid: number, signal: SignalName): SignalOutcome {
  if (!isValidPid(pid)) return "refused";
  try {
    process.kill(pid, signal);
    return "signalled";
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "eperm";
    return "gone";
  }
}

/** Reads the current process's ancestor PID set up to PID 1 on macOS (`sysctl`) or Linux (`/proc`). */
export function readSelfAncestors(
  platform: NodeJS.Platform = process.platform,
  selfPid: number = process.pid,
  macLib?: MacLibSystem | null,
): Set<number> {
  if (platform === "darwin") return readMacAncestors(selfPid, macLib);
  if (platform === "linux") return readLinuxAncestors(selfPid);
  return new Set();
}

export interface SafeSignalDeps {
  selfPid: number;
  ancestors: ReadonlySet<number>;
  useFlavor17: boolean;
  readProcess: (pid: number) => ProcessSnapshotRow | null;
  pidfd: LinuxPidfd | null;
  killProcess: (pid: number, signal: SignalName) => SignalOutcome;
}

/**
 * PT3, PT12: verifies safety invariants + exact process identity and delivers a single-PID signal
 * (`SIGTERM` or `SIGKILL`), using Linux `pidfd_open` + verify + `pidfd_send_signal` where available
 * and falling back cleanly to verify-then-`kill` on `ENOSYS`/`EPERM` or non-Linux.
 */
export function safeSignalTarget(target: EndTarget, signal: SignalName, deps: SafeSignalDeps): SignalOutcome {
  if (!isValidPid(target.pid) || target.pid === deps.selfPid || deps.ancestors.has(target.pid)) {
    return "refused";
  }

  if (deps.pidfd !== null) {
    const fd = deps.pidfd.pidfdOpen(target.pid);
    if (fd >= 0) {
      try {
        // Pin first via `pidfd_open`, then verify identity while pinned -> immune to PID reuse!
        if (!matchesProcessIdentity(target, deps.readProcess(target.pid), deps.useFlavor17)) {
          return "gone";
        }
        const sigNum = signal === "SIGKILL" ? SIGKILL_NUM : SIGTERM_NUM;
        if (deps.pidfd.pidfdSendSignal(fd, sigNum) === 0) {
          return "signalled";
        }
      } finally {
        deps.pidfd.closeFd(fd);
      }
      // `pidfd_send_signal` failed (`ESRCH`, `EPERM`, or `ENOSYS`): re-check identity and classify via `kill`.
      if (!matchesProcessIdentity(target, deps.readProcess(target.pid), deps.useFlavor17)) {
        return "gone";
      }
      return deps.killProcess(target.pid, signal);
    }
  }

  if (!matchesProcessIdentity(target, deps.readProcess(target.pid), deps.useFlavor17)) {
    return "gone";
  }
  return deps.killProcess(target.pid, signal);
}

/**
 * PT3, PT12: runs one ordered termination wave over `targets`:
 * 1. Filters safe targets and orders parent-before-child (ascending `startTime`).
 * 2. Sends `SIGTERM` to each verified target.
 * 3. Waits up to `passMs` (returning early as soon as all signalled targets exit or change identity).
 * 4. Sends `SIGKILL` to any target still confirmed alive with matching identity.
 */
export async function runTerminationWave(
  targets: readonly EndTarget[],
  deps: SafeSignalDeps,
  opts: {
    passMs: number;
    pollMs: number;
    deadlineAt?: number;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
  },
): Promise<{ eperm: EndTarget[]; sigkilled: EndTarget[]; signalledCount: number }> {
  const ordered = sortParentBeforeChild(targets);
  const waiting: EndTarget[] = [];
  const eperm: EndTarget[] = [];
  const sigkilled: EndTarget[] = [];
  let signalledCount = 0;

  for (const target of ordered) {
    const res = safeSignalTarget(target, "SIGTERM", deps);
    if (res === "signalled") {
      waiting.push(target);
      signalledCount++;
    } else if (res === "eperm") {
      eperm.push(target);
    }
  }

  if (waiting.length === 0) return { eperm, sigkilled, signalledCount };

  const startMs = opts.now();
  const maxDeadline = opts.deadlineAt !== undefined ? Math.min(startMs + Math.max(0, opts.passMs), opts.deadlineAt) : startMs + Math.max(0, opts.passMs);
  let remaining = waiting;
  let stepMs = remaining.length > LARGE_SURVIVOR_THRESHOLD ? Math.max(opts.pollMs, 50) : opts.pollMs;

  while (remaining.length > 0) {
    remaining = remaining.filter(t => matchesProcessIdentity(t, deps.readProcess(t.pid), deps.useFlavor17));
    if (remaining.length === 0) break;
    const left = maxDeadline - opts.now();
    if (left <= 0) break;
    await opts.sleep(Math.min(stepMs, left));
    stepMs = Math.min(MAX_POLL_MS, stepMs * 2);
  }

  if (remaining.length > 0) {
    let killedAny = false;
    for (const target of remaining) {
      const res = safeSignalTarget(target, "SIGKILL", deps);
      if (res === "signalled") {
        killedAny = true;
        sigkilled.push(target);
      } else if (res === "eperm") {
        eperm.push(target);
      }
    }
    if (killedAny) {
      const budgetLeft = opts.deadlineAt !== undefined ? Math.max(0, opts.deadlineAt - opts.now()) : KILL_SETTLE_MS;
      const settleWindow = Math.min(KILL_SETTLE_MS, budgetLeft, Math.max(opts.pollMs, opts.passMs));
      if (settleWindow > 0) {
        const settleEnd = opts.now() + settleWindow;
        let settleStep = remaining.length > LARGE_SURVIVOR_THRESHOLD ? Math.max(opts.pollMs, 50) : opts.pollMs;
        while (opts.now() < settleEnd) {
          const stillUp = remaining.some(t => matchesProcessIdentity(t, deps.readProcess(t.pid), deps.useFlavor17));
          if (!stillUp) break;
          await opts.sleep(Math.min(settleStep, Math.max(1, settleEnd - opts.now())));
          settleStep = Math.min(MAX_POLL_MS, settleStep * 2);
        }
      }
    }
  }

  return { eperm, sigkilled, signalledCount };
}

function targetKey(t: Pick<EndTarget, "pid" | "startTime">): string {
  return `${t.pid}:${t.startTime}`;
}

/**
 * PT3: sweeps every tracked descendant of `recordId` after F6 ends the root (or root self-exit)
 * in at most `maxPasses` (3) ordered passes of up to `passMs` (1 s) each (`TREE_END_MS = 3_000`),
 * bounded by an overall wall-clock budget of `maxPasses * passMs`.
 * Never signals invalid PIDs, reused PIDs, `selfPid`, ancestors, or `-pid`.
 * Counts and logs once (capped per tree) any descendant still confirmed alive or `EPERM` after all passes.
 */
export async function endProcessTree(options: EndTreeOptions): Promise<EndTreeResult> {
  const platform = options.platform ?? process.platform;
  const selfPid = options.selfPid ?? process.pid;
  const passMs = Math.max(0, options.passMs ?? TREE_END_PASS_MS);
  const maxPasses = Math.max(1, Math.floor(options.maxPasses ?? TREE_END_PASSES));
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? DEFAULT_POLL_MS));
  const sleep = options.sleep ?? (ms => Bun.sleep(ms));
  const now = options.now ?? (() => performance.now());
  const readProcess = options.readProcess ?? (pid => options.tree.readProcess(pid));
  const ancestors = options.ancestors ?? readSelfAncestors(platform, selfPid);
  const pidfd = options.pidfd !== undefined ? options.pidfd : bindLinuxPidfd(platform);
  const killProcess = options.killProcess ?? defaultKillProcess;

  const deps: SafeSignalDeps = {
    selfPid,
    ancestors,
    useFlavor17: options.tree.useFlavor17,
    readProcess,
    pidfd,
    killProcess,
  };

  const totalDeadline = now() + maxPasses * passMs;
  const epermByKey = new Map<string, TrackedDescendant>();
  const sigkilledKeys = new Set<string>();
  let passes = 0;

  for (let pass = 0; pass < maxPasses; pass++) {
    if (pass > 0 && now() >= totalDeadline) break;
    const discovered = options.tree.lookNow(options.recordId);
    const targets = discovered.filter(d => {
      if (!isValidPid(d.pid) || d.pid === selfPid || ancestors.has(d.pid)) return false;
      const key = targetKey(d);
      if (epermByKey.has(key) || sigkilledKeys.has(key)) return false;
      return matchesProcessIdentity(d, readProcess(d.pid), deps.useFlavor17);
    });
    if (targets.length === 0) break;

    passes++;
    const remainingBudget = Math.max(0, totalDeadline - now());
    const wave = await runTerminationWave(targets, deps, {
      passMs: Math.min(passMs, remainingBudget),
      pollMs,
      deadlineAt: totalDeadline,
      sleep,
      now,
    });
    for (const denied of wave.eperm) {
      epermByKey.set(targetKey(denied), {
        pid: denied.pid,
        startTime: denied.startTime,
        ...(denied.uniqueId !== undefined ? { uniqueId: denied.uniqueId } : {}),
        name: denied.name,
      });
    }
    for (const killed of wave.sigkilled) {
      sigkilledKeys.add(targetKey(killed));
    }
  }

  // Final look after the passes to collect confirmed-alive or EPERM survivors (never dead/reused PIDs!).
  const finalSeen = options.tree.lookNow(options.recordId);
  const strayMap = new Map<number, TrackedDescendant>();
  for (const d of [...finalSeen, ...epermByKey.values()]) {
    if (!isValidPid(d.pid) || d.pid === selfPid || ancestors.has(d.pid)) continue;
    if (!matchesProcessIdentity(d, readProcess(d.pid), deps.useFlavor17)) continue;
    strayMap.set(d.pid, d);
  }

  const survivors = sortParentBeforeChild([...strayMap.values()]);
  if (survivors.length > 0 && options.log !== undefined) {
    const logged = survivors.slice(0, MAX_STRAY_LOGS_PER_TREE);
    for (const s of logged) {
      try {
        options.log.error(
          `stray process survived tree end: record=${options.recordId} name=${sanitizeProgramBasename(s.name)}`,
        );
      } catch {
        // Never allow logging errors to disrupt tree cleanup.
      }
    }
    if (survivors.length > MAX_STRAY_LOGS_PER_TREE) {
      try {
        options.log.error(
          `stray process log suppressed: record=${options.recordId} count=${survivors.length - MAX_STRAY_LOGS_PER_TREE}`,
        );
      } catch {
        // Ignore logging failure.
      }
    }
  }

  return {
    stray: survivors.length,
    survivors,
    passes,
  };
}

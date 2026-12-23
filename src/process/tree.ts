// PT2: whole-tree follower across macOS and Linux (without the PR (f) `NOTE_FORK` watcher).
// Tracks root processes and their descendants with per-process coalesced backoff (`50 ms ->
// 250 ms -> 1 s -> 4 s -> 10 s`), `DI14` zero idle timers, per-tree memory caps (`1,024` live +
// `1,024` exited `p_uniqueid` FIFO), macOS flavor 17 + fallback, and Linux positive `HOME`/`cwd`
// attribution for adopted orphans.

import { realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { Log } from "../server/serve";
import { attributeLinuxAdoptedChild, readLinuxMemoryBytes, readLinuxProcess, snapshotLinuxProcesses } from "./linux-proc";
import {
  bindMacLibSystem,
  probeMacFlavor17,
  readMacMemoryBytes,
  readMacProcess,
  snapshotMacProcesses,
  type MacLibSystem,
} from "./macos-proc";
import type { ProcessLedger } from "./records";
import { isDirectChild, isValidPid } from "./spawn";

/** PT2: coalesced look backoff schedule (matches F6's `LOOK_MS = 10_000` at steady state). */
export const LOOK_BACKOFF_MS = [50, 250, 1_000, 4_000, 10_000] as const;
/** PT2: cost-adaptive minimum gap factor — next timed look waits at least `20 ×` last look duration (~5% main-thread cap). */
export const LOOK_COST_FACTOR = 20;
/** PT2: cap on live descendants tracked per root tree. */
export const MAX_TREE_LIVE_DESCENDANTS = 1_024;
/** PT2: FIFO cap on retained exited `p_uniqueid`s per root tree (macOS flavor 17). */
export const MAX_TREE_EXITED_UNIQUE_IDS = 1_024;

export interface ProcessSnapshotRow {
  pid: number;
  ppid: number;
  /** Canonical unsigned decimal string (`start_time_us` on macOS, `starttime` ticks on Linux). */
  startTime: string;
  /** macOS flavor 17 `p_uniqueid` (canonical unsigned decimal string). */
  uniqueId?: string;
  /** macOS flavor 17 `p_puniqueid` (canonical unsigned decimal string). */
  parentUniqueId?: string;
  name: string;
  /** True when the OS reports the process as an unreaped zombie (never tracked as live). */
  zombie?: boolean;
  /** Linux fallback `rss * pageSize` bytes parsed from `/proc/<pid>/stat` (avoids a second stat open). */
  rssBytes?: number;
}

export interface TrackedDescendant {
  readonly pid: number;
  readonly startTime: string;
  readonly uniqueId?: string;
  readonly name: string;
}

export interface TreeOsAdapter {
  readonly platform: "darwin" | "linux";
  readonly useFlavor17: boolean;
  readProcess(pid: number): ProcessSnapshotRow | null;
  snapshot(): ProcessSnapshotRow[];
  /** PT7: reads live physical/proportional resident memory in bytes for one tracked PID. */
  readMemoryBytes?(pid: number, fallbackRssBytes?: number): number | null;
  /** Linux positive attribution hook for adopted children (`PPid === selfPid`). */
  attributeAdopted?(pid: number, folderToTreeId: ReadonlyMap<string, string>): string | null;
}

export interface TreeTimerScheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface TreeFollowerOptions {
  ledger: ProcessLedger;
  log?: Log;
  now?: () => number;
  platform?: NodeJS.Platform;
  selfPid?: number;
  backoffMs?: readonly number[];
  /** PT2: multiplier on last look duration for the next timed look floor (default `20` = ~5% main-thread bound). */
  costFactor?: number;
  isDirect?: (pid: number) => boolean;
  /** Injectable OS adapter for cross-platform unit tests (including fallback mode tests). */
  os?: TreeOsAdapter;
  /** Injectable macOS libSystem for tests. */
  macLib?: MacLibSystem | null;
  /** Injectable timer scheduler for deterministic counted unit tests. */
  schedule?: TreeTimerScheduler;
  /** Set `false` to disable scheduling timers (for synchronous unit tests). */
  scheduleTimers?: boolean;
  /** Optional hook invoked after a tree scan updates descendants/memory (zero extra timers). */
  onScan?: () => void;
}

export interface RegisterTreeInput {
  recordId: string;
  rootPid: number;
  /** Process working/HOME folder (used on Linux for positive adopted-child attribution). */
  folder: string;
  /**
   * PT12: optional callback invoked when the tracked descendant identity set changes.
   * Return a positive millisecond retry delay when persistence was held back by a rate limit:
   * the follower will not mark the new set persisted yet and will schedule a trailing look via
   * the shared timer at the end of that delay.
   */
  onDescendantsChanged?(descendants: readonly TrackedDescendant[]): number | void;
}

export interface TreeFollower {
  readonly degraded: boolean;
  readonly useFlavor17: boolean;
  /** Begins tracking a newly started root process and schedules its initial 50 ms look. */
  track(input: RegisterTreeInput): void;
  /** Restarts the per-tree coalesced look backoff when a new run begins in this root process. */
  onRunStarted(recordId: string): void;
  /** Performs an immediate synchronous look across tracked trees and returns `recordId`'s descendants. */
  lookNow(recordId?: string): TrackedDescendant[];
  /** Reads a single live process identity through this follower's OS adapter (for PT3 verification). */
  readProcess(pid: number): ProcessSnapshotRow | null;
  /** Returns currently tracked descendants for `recordId` without re-scanning. */
  descendantsOf(recordId: string): TrackedDescendant[];
  /** Whether `pid` is currently tracked as a descendant of any active tree (wired to PT14). */
  isTrackedDescendant(pid: number): boolean;
  /** Stops tracking `recordId` and clears the shared look timer when no trees remain (`DI14`). */
  untrack(recordId: string): void;
  /** Number of currently armed look timers (`0` when idle, at most `1` shared timer while active, `DI14`). */
  activeTimerCount(): number;
  /** Clears the shared timer and all tracked trees (`DI14`). */
  stop(): void;
}

interface TrackedTreeState {
  recordId: string;
  rootPid: number;
  rootStartTime: string | null;
  rootUniqueId: string | null;
  rootExited: boolean;
  /** Canonical absolute folder path (`null` if omitted/invalid, never registered as `/`). */
  folder: string | null;
  descendants: Map<number, TrackedDescendant>;
  knownUniqueIds: Set<string>;
  exitedUniqueIds: Set<string>;
  backoffIndex: number;
  dueAt: number;
  pendingWriteRetryAt: number | null;
  lastDescendantSig: string;
  onDescendantsChanged?: (descendants: readonly TrackedDescendant[]) => number | void;
}

function parseBigIntSafe(s: string): bigint | null {
  if (!/^\d{1,20}$/.test(s)) return null;
  try {
    return BigInt(s);
  } catch {
    return null;
  }
}

function canonicalFolder(raw: string): string | null {
  if (raw.length === 0 || !isAbsolute(raw)) return null;
  let resolved: string;
  try {
    resolved = realpathSync(raw);
  } catch {
    resolved = resolve(raw);
  }
  return resolved !== sep ? resolved : null;
}

function buildDefaultOsAdapter(
  platform: NodeJS.Platform,
  selfPid: number,
  log?: Log,
  macLib?: MacLibSystem | null,
): { adapter: TreeOsAdapter; degraded: boolean } | null {
  if (platform === "darwin") {
    const lib = macLib !== undefined ? macLib : bindMacLibSystem("darwin");
    const flavor17 = probeMacFlavor17(lib, selfPid);
    if (!flavor17) {
      log?.error("process tracking: macOS unique id unavailable; falling back to pid + start time");
    }
    return {
      degraded: !flavor17,
      adapter: {
        platform: "darwin",
        useFlavor17: flavor17,
        readProcess: pid => readMacProcess(pid, flavor17, lib),
        snapshot: () => snapshotMacProcesses(flavor17, lib),
        readMemoryBytes: pid => readMacMemoryBytes(pid, lib),
      },
    };
  }
  if (platform === "linux") {
    return {
      degraded: false,
      adapter: {
        platform: "linux",
        useFlavor17: false,
        readProcess: pid => readLinuxProcess(pid),
        snapshot: () => snapshotLinuxProcesses(),
        readMemoryBytes: (pid, fallbackRssBytes) => readLinuxMemoryBytes(pid, fallbackRssBytes),
        attributeAdopted: (pid, folders) => attributeLinuxAdoptedChild(pid, folders),
      },
    };
  }
  return null;
}

export function openTreeFollower(options: TreeFollowerOptions): TreeFollower {
  const platform = options.platform ?? process.platform;
  const selfPid = options.selfPid ?? process.pid;
  const now = options.now ?? (() => performance.now());
  const backoffMs = options.backoffMs ?? LOOK_BACKOFF_MS;
  const firstDelay = backoffMs[0] ?? 50;
  const costFactor = Math.max(0, options.costFactor ?? LOOK_COST_FACTOR);
  const checkDirect = options.isDirect ?? isDirectChild;
  const scheduleTimers = options.scheduleTimers !== false;
  const scheduler: TreeTimerScheduler = options.schedule ?? {
    set(fn, ms) {
      const handle = setTimeout(fn, ms);
      handle.unref();
      return handle;
    },
    clear(handle) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };

  const resolved =
    options.os !== undefined
      ? { adapter: options.os, degraded: options.os.platform === "darwin" && !options.os.useFlavor17 }
      : buildDefaultOsAdapter(platform, selfPid, options.log, options.macLib);

  if (resolved === null) {
    return {
      degraded: true,
      useFlavor17: false,
      track() {},
      onRunStarted() {},
      lookNow: () => [],
      readProcess: () => null,
      descendantsOf: () => [],
      isTrackedDescendant: () => false,
      untrack() {},
      activeTimerCount: () => 0,
      stop() {},
    };
  }

  const { adapter, degraded } = resolved;
  const trees = new Map<string, TrackedTreeState>();
  const folderToTreeId = new Map<string, string>();
  let sharedTimer: unknown = null;
  let sharedTimerDueAt: number | null = null;
  let nextTimedLookNotBefore = -Infinity;
  let stopped = false;

  function delayForIndex(idx: number): number {
    return backoffMs[Math.min(idx, backoffMs.length - 1)] ?? 10_000;
  }

  function addExitedUniqueId(tree: TrackedTreeState, uid: string): void {
    if (tree.exitedUniqueIds.has(uid)) return;
    if (tree.exitedUniqueIds.size >= MAX_TREE_EXITED_UNIQUE_IDS) {
      const oldest = tree.exitedUniqueIds.values().next().value;
      if (oldest !== undefined) tree.exitedUniqueIds.delete(oldest);
    }
    tree.exitedUniqueIds.add(uid);
  }

  function clearSharedTimer(): void {
    if (sharedTimer !== null) {
      scheduler.clear(sharedTimer);
      sharedTimer = null;
    }
    sharedTimerDueAt = null;
  }

  function syncSharedTimer(): void {
    if (!scheduleTimers || stopped || trees.size === 0) {
      clearSharedTimer();
      return;
    }
    let earliest = Infinity;
    for (const tree of trees.values()) {
      const treeNext =
        tree.pendingWriteRetryAt !== null ? Math.min(tree.dueAt, tree.pendingWriteRetryAt) : tree.dueAt;
      if (treeNext < earliest) earliest = treeNext;
    }
    const targetAt = Math.max(earliest, nextTimedLookNotBefore);
    if (sharedTimer !== null && sharedTimerDueAt === targetAt) return;
    clearSharedTimer();
    const delay = Math.max(0, Math.ceil(targetAt - now()));
    sharedTimerDueAt = targetAt;
    sharedTimer = scheduler.set(() => {
      sharedTimer = null;
      sharedTimerDueAt = null;
      if (stopped || trees.size === 0) return;
      const scanStart = now();
      for (const tree of trees.values()) {
        if (tree.pendingWriteRetryAt !== null && tree.pendingWriteRetryAt <= scanStart + firstDelay) {
          tree.pendingWriteRetryAt = null;
        }
      }
      runScan(false);
      const scanEnd = now();
      const scanMs = Math.max(0, scanEnd - scanStart);
      const minGap = Math.max(firstDelay, Math.ceil(scanMs * costFactor));
      nextTimedLookNotBefore = scanEnd + minGap;
      // Every tree that was due — or would be due within the shortest gap — was served by this scan.
      for (const tree of trees.values()) {
        if (tree.dueAt <= scanStart + firstDelay) {
          if (tree.backoffIndex < backoffMs.length - 1) tree.backoffIndex++;
          tree.dueAt = scanEnd + delayForIndex(tree.backoffIndex);
        }
      }
      syncSharedTimer();
    }, delay);
  }

  function addDescendant(tree: TrackedTreeState, row: ProcessSnapshotRow): boolean {
    if (tree.descendants.has(row.pid)) return false;
    if (tree.descendants.size >= MAX_TREE_LIVE_DESCENDANTS) return false;
    tree.descendants.set(row.pid, {
      pid: row.pid,
      startTime: row.startTime,
      ...(row.uniqueId !== undefined ? { uniqueId: row.uniqueId } : {}),
      name: row.name,
    });
    if (adapter.useFlavor17 && row.uniqueId !== undefined) {
      tree.knownUniqueIds.add(row.uniqueId);
    }
    return true;
  }

  function untrackInternal(recordId: string): void {
    const tree = trees.get(recordId);
    if (tree === undefined) return;
    trees.delete(recordId);
    if (tree.folder !== null && folderToTreeId.get(tree.folder) === recordId) {
      folderToTreeId.delete(tree.folder);
    }
    syncSharedTimer();
  }

  function runScan(syncIfRetryScheduled = true): void {
    if (trees.size === 0) return;
    const rows = adapter.snapshot();
    const byPid = new Map<number, ProcessSnapshotRow>();
    for (const row of rows) {
      if (!isValidPid(row.pid) || row.pid === selfPid) continue;
      byPid.set(row.pid, row);
    }

    // Step 1: verify root identity (blocking PID reuse hijacks!) and prune dead/zombie/reused descendants.
    const claimedPids = new Set<number>();
    const rootAliveByTree = new Map<string, boolean>();

    for (const tree of trees.values()) {
      const rootRow = byPid.get(tree.rootPid);
      let rootAlive = false;

      if (!tree.rootExited && rootRow !== undefined && !rootRow.zombie) {
        if (tree.rootStartTime === null) {
          // Late hydration allowed ONLY if the process is still directly our own child (`ppid === selfPid`).
          if (rootRow.ppid === selfPid) {
            tree.rootStartTime = rootRow.startTime;
            if (adapter.useFlavor17 && rootRow.uniqueId !== undefined) {
              tree.rootUniqueId = rootRow.uniqueId;
              tree.knownUniqueIds.add(rootRow.uniqueId);
            }
            rootAlive = true;
          }
        } else {
          const sameStart = rootRow.startTime === tree.rootStartTime;
          const sameUniq = !adapter.useFlavor17 || tree.rootUniqueId === null || rootRow.uniqueId === tree.rootUniqueId;
          rootAlive = sameStart && sameUniq;
        }
      }

      if (rootAlive) {
        claimedPids.add(tree.rootPid);
      } else {
        // Sticky once dead/zombie/reused so a later reused PID can never re-attach as this root.
        tree.rootExited = true;
        if (tree.rootUniqueId !== null) {
          tree.knownUniqueIds.delete(tree.rootUniqueId);
          addExitedUniqueId(tree, tree.rootUniqueId);
        }
      }
      rootAliveByTree.set(tree.recordId, rootAlive);

      for (const [pid, desc] of [...tree.descendants]) {
        const cur = byPid.get(pid);
        const sameIdentity =
          cur !== undefined &&
          !cur.zombie &&
          cur.startTime === desc.startTime &&
          (!adapter.useFlavor17 || desc.uniqueId === undefined || cur.uniqueId === desc.uniqueId);
        if (!sameIdentity) {
          tree.descendants.delete(pid);
          if (desc.uniqueId !== undefined) {
            tree.knownUniqueIds.delete(desc.uniqueId);
            addExitedUniqueId(tree, desc.uniqueId);
          }
        } else {
          if (cur.name !== desc.name) {
            tree.descendants.set(pid, {
              pid: desc.pid,
              startTime: desc.startTime,
              ...(desc.uniqueId !== undefined ? { uniqueId: desc.uniqueId } : {}),
              name: cur.name,
            });
          }
          claimedPids.add(pid);
        }
      }
    }

    // Step 2 (Linux): positive per-tree attribution for unattached live adopted children (`PPid === selfPid`).
    if (adapter.platform === "linux" && adapter.attributeAdopted !== undefined && folderToTreeId.size > 0) {
      for (const row of byPid.values()) {
        if (row.zombie || row.ppid !== selfPid) continue;
        if (claimedPids.has(row.pid) || checkDirect(row.pid)) continue;
        const matchedTreeId = adapter.attributeAdopted(row.pid, folderToTreeId);
        if (matchedTreeId === null) continue;
        const tree = trees.get(matchedTreeId);
        if (tree === undefined) continue;
        if (tree.rootStartTime !== null) {
          const rootStart = parseBigIntSafe(tree.rootStartTime);
          const childStart = parseBigIntSafe(row.startTime);
          if (rootStart !== null && childStart !== null && childStart < rootStart) continue;
        }
        if (addDescendant(tree, row)) claimedPids.add(row.pid);
      }
    }

    // Step 3: O(N) indexed BFS across all tracked trees (eliminating O(depth * N * T) fixed-point scans).
    const byPpid = new Map<number, ProcessSnapshotRow[]>();
    const byParentUniqueId = new Map<string, ProcessSnapshotRow[]>();
    for (const row of byPid.values()) {
      if (claimedPids.has(row.pid) || checkDirect(row.pid)) continue;
      let ppList = byPpid.get(row.ppid);
      if (ppList === undefined) {
        ppList = [];
        byPpid.set(row.ppid, ppList);
      }
      ppList.push(row);
      if (adapter.useFlavor17 && row.parentUniqueId !== undefined && row.parentUniqueId !== "0") {
        let uList = byParentUniqueId.get(row.parentUniqueId);
        if (uList === undefined) {
          uList = [];
          byParentUniqueId.set(row.parentUniqueId, uList);
        }
        uList.push(row);
      }
    }

    for (const tree of trees.values()) {
      const pidQueue: Array<{ pid: number; startTime: string; uniqueId?: string }> = [];
      const uniqQueue: string[] = [];
      const visitedUids = new Set<string>();

      const enqueueUid = (uid: string | null | undefined) => {
        if (!adapter.useFlavor17 || uid === null || uid === undefined || uid === "0" || visitedUids.has(uid)) return;
        visitedUids.add(uid);
        uniqQueue.push(uid);
      };

      if (rootAliveByTree.get(tree.recordId) && tree.rootStartTime !== null) {
        pidQueue.push({
          pid: tree.rootPid,
          startTime: tree.rootStartTime,
          ...(tree.rootUniqueId !== null ? { uniqueId: tree.rootUniqueId } : {}),
        });
      }
      for (const desc of tree.descendants.values()) {
        pidQueue.push({
          pid: desc.pid,
          startTime: desc.startTime,
          ...(desc.uniqueId !== undefined ? { uniqueId: desc.uniqueId } : {}),
        });
      }
      if (adapter.useFlavor17) {
        for (const uid of tree.knownUniqueIds) enqueueUid(uid);
        for (const uid of tree.exitedUniqueIds) enqueueUid(uid);
      }

      const admitRow = (row: ProcessSnapshotRow) => {
        if (claimedPids.has(row.pid) || checkDirect(row.pid)) return;
        if (row.zombie) {
          // Harvest zombie's uniqueId so any live orphan whose parent is this zombie still matches.
          claimedPids.add(row.pid);
          if (adapter.useFlavor17 && row.uniqueId !== undefined) {
            addExitedUniqueId(tree, row.uniqueId);
            enqueueUid(row.uniqueId);
          }
          return;
        }
        if (addDescendant(tree, row)) {
          claimedPids.add(row.pid);
          pidQueue.push({
            pid: row.pid,
            startTime: row.startTime,
            ...(row.uniqueId !== undefined ? { uniqueId: row.uniqueId } : {}),
          });
          enqueueUid(row.uniqueId);
        }
      };

      let pidHead = 0;
      let uniqHead = 0;
      while (pidHead < pidQueue.length || uniqHead < uniqQueue.length) {
        while (uniqHead < uniqQueue.length) {
          const parentUid = uniqQueue[uniqHead++]!;
          const children = byParentUniqueId.get(parentUid);
          if (children === undefined) continue;
          for (const row of children) admitRow(row);
        }

        while (pidHead < pidQueue.length) {
          const parent = pidQueue[pidHead++]!;
          const children = byPpid.get(parent.pid);
          if (children === undefined) continue;
          const parentStart = parseBigIntSafe(parent.startTime);
          if (parentStart === null) continue;
          for (const row of children) {
            if (claimedPids.has(row.pid) || checkDirect(row.pid)) continue;
            // When flavor 17 is active and both parent uniqueId and child parentUniqueId are known,
            // treat a mismatch as definitive negative proof (never overridden by ppid + startTime!).
            if (
              adapter.useFlavor17 &&
              parent.uniqueId !== undefined &&
              row.parentUniqueId !== undefined &&
              row.parentUniqueId !== "0" &&
              row.parentUniqueId !== parent.uniqueId
            ) {
              continue;
            }
            const childStart = parseBigIntSafe(row.startTime);
            if (childStart === null || childStart < parentStart) continue;
            admitRow(row);
          }
        }
      }
    }

    // Step 4: publish descendant counts, basenames, and live tree memory to PT1 ledger (and notify PT12 on change).
    let scheduledRetry = false;
    for (const tree of trees.values()) {
      const names: string[] = [];
      for (const d of tree.descendants.values()) names.push(d.name);
      options.ledger.updateDescendants(tree.recordId, tree.descendants.size, names);
      if (adapter.readMemoryBytes !== undefined) {
        let totalBytes = 0;
        let sampledAny = false;
        if (rootAliveByTree.get(tree.recordId)) {
          const rootMem = adapter.readMemoryBytes(tree.rootPid, byPid.get(tree.rootPid)?.rssBytes);
          if (rootMem !== null && Number.isSafeInteger(rootMem) && rootMem >= 0) {
            totalBytes += rootMem;
            sampledAny = true;
          }
        }
        for (const pid of tree.descendants.keys()) {
          const descMem = adapter.readMemoryBytes(pid, byPid.get(pid)?.rssBytes);
          if (descMem !== null && Number.isSafeInteger(descMem) && descMem >= 0) {
            totalBytes += descMem;
            sampledAny = true;
          }
        }
        options.ledger.updateMemory(tree.recordId, sampledAny ? totalBytes : null);
      }
      if (tree.onDescendantsChanged !== undefined) {
        const list = [...tree.descendants.values()];
        const sig = list
          .map(d => `${d.pid}:${d.startTime}:${d.uniqueId ?? ""}`)
          .sort()
          .join(",");
        if (sig !== tree.lastDescendantSig) {
          let retryAfterMs: number | void;
          try {
            retryAfterMs = tree.onDescendantsChanged(list);
          } catch {
            // Never allow crash-record persistence errors to disrupt tree tracking.
            retryAfterMs = undefined;
          }
          if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
            // Write was held back by rate limit: do NOT remember `sig` yet, and schedule a trailing flush.
            tree.pendingWriteRetryAt = now() + retryAfterMs;
            scheduledRetry = true;
          } else {
            tree.lastDescendantSig = sig;
            tree.pendingWriteRetryAt = null;
          }
        }
      }
    }
    if (scheduledRetry && syncIfRetryScheduled) syncSharedTimer();
    if (options.onScan !== undefined) {
      try {
        options.onScan();
      } catch {
        // Never allow observer errors to disrupt tree tracking.
      }
    }
  }

  return {
    degraded,
    useFlavor17: adapter.useFlavor17,

    track(input) {
      if (stopped || !isValidPid(input.rootPid)) return;
      if (trees.has(input.recordId)) untrackInternal(input.recordId);

      const folder = canonicalFolder(input.folder);
      const initial = adapter.readProcess(input.rootPid);
      const knownUniqueIds = new Set<string>();
      const exitedUniqueIds = new Set<string>();
      const initialZombie = initial?.zombie === true;
      if (adapter.useFlavor17 && initial?.uniqueId !== undefined) {
        if (initialZombie) exitedUniqueIds.add(initial.uniqueId);
        else knownUniqueIds.add(initial.uniqueId);
      }
      const state: TrackedTreeState = {
        recordId: input.recordId,
        rootPid: input.rootPid,
        rootStartTime: initial?.startTime ?? null,
        rootUniqueId: adapter.useFlavor17 ? (initial?.uniqueId ?? null) : null,
        rootExited: initialZombie,
        folder,
        descendants: new Map(),
        knownUniqueIds,
        exitedUniqueIds,
        backoffIndex: 0,
        dueAt: now() + firstDelay,
        pendingWriteRetryAt: null,
        lastDescendantSig: "",
        onDescendantsChanged: input.onDescendantsChanged,
      };
      trees.set(input.recordId, state);
      if (folder !== null) folderToTreeId.set(folder, input.recordId);
      if (initial !== null && !initialZombie && adapter.readMemoryBytes !== undefined) {
        const initialMem = adapter.readMemoryBytes(input.rootPid, initial.rssBytes);
        if (initialMem !== null && Number.isSafeInteger(initialMem) && initialMem >= 0) {
          options.ledger.updateMemory(input.recordId, initialMem);
        }
      }
      syncSharedTimer();
    },

    onRunStarted(recordId) {
      if (stopped) return;
      const tree = trees.get(recordId);
      if (tree === undefined) return;
      tree.backoffIndex = 0;
      // Keep an already-sooner due time so continuous traffic can never starve scans.
      const candidateDue = now() + firstDelay;
      if (candidateDue < tree.dueAt) tree.dueAt = candidateDue;
      syncSharedTimer();
    },

    lookNow(recordId) {
      runScan();
      if (recordId === undefined) return [];
      const tree = trees.get(recordId);
      return tree !== undefined ? [...tree.descendants.values()] : [];
    },

    readProcess(pid) {
      return adapter.readProcess(pid);
    },

    descendantsOf(recordId) {
      const tree = trees.get(recordId);
      return tree !== undefined ? [...tree.descendants.values()] : [];
    },

    isTrackedDescendant(pid) {
      for (const tree of trees.values()) {
        if (tree.descendants.has(pid)) return true;
      }
      return false;
    },

    untrack(recordId) {
      untrackInternal(recordId);
    },

    activeTimerCount() {
      return sharedTimer !== null ? 1 : 0;
    },

    stop() {
      if (stopped) return;
      stopped = true;
      clearSharedTimer();
      trees.clear();
      folderToTreeId.clear();
    },
  };
}

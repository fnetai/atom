// PT13: the one door for starting a process in Atom. Every production spawn in `src/` goes through
// this module so Linux's targeted main-thread zombie reaper (PT14) knows every live async child PID
// synchronously and can never steal a `Bun.spawn` child via `waitpid`.

/** PT2, PT3, PT12, PT13: upper bound of a signed 32-bit `pid_t` (`INT32_MAX`). */
export const MAX_PID = 2_147_483_647;

/** PT2, PT3, PT12, PT13: validates a PID as a safe integer in `2..INT32_MAX` before any FFI/syscall. */
export function isValidPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid >= 2 && pid <= MAX_PID;
}

/**
 * Active direct async child PIDs with a refcount so same-tick PID reuse inside an `onExit` callback
 * cannot have the old child's microtask cleanup delete the new child's entry.
 */
const directPidCounts = new Map<number, number>();

function trackDirectPid(pid: number): () => void {
  if (!isValidPid(pid)) return () => {};
  directPidCounts.set(pid, (directPidCounts.get(pid) ?? 0) + 1);
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    const count = directPidCounts.get(pid);
    if (count === undefined || count <= 1) directPidCounts.delete(pid);
    else directPidCounts.set(pid, count - 1);
  };
}

/** PT13, PT14: whether `pid` is a currently live direct async child started by Atom itself. */
export function isDirectChild(pid: number): boolean {
  return directPidCounts.has(pid);
}

/** PT13, PT14: snapshot of all currently live direct async child PIDs started by Atom. */
export function directChildPids(): number[] {
  return [...directPidCounts.keys()];
}

/** Return type of `spawn(...)` so callers need never reference `Bun.spawn` directly. */
export type SpawnedProcess = ReturnType<typeof Bun.spawn>;

/**
 * PT13: starts an async child process through the one door, recording its PID synchronously in
 * `directPids` before yielding and removing it on exit settlement (`child.exited.then(c, c)`,
 * which neither surfaces unhandled rejections nor re-refs a `.unref()`'d child).
 */
export const spawn: typeof Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
  const child = (Bun.spawn as (...a: Parameters<typeof Bun.spawn>) => SpawnedProcess)(...args);
  const cleanup = trackDirectPid(child.pid);
  child.exited.then(cleanup, cleanup);
  return child;
}) as typeof Bun.spawn;

/**
 * PT13: starts a synchronous child process through the one door. Because `Bun.spawnSync` blocks
 * the main JS thread until its child is reaped, it cannot race with a main-thread reaper (PT14).
 */
export const spawnSync: typeof Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) =>
  (Bun.spawnSync as (...a: Parameters<typeof Bun.spawnSync>) => ReturnType<typeof Bun.spawnSync>)(...args)) as typeof Bun.spawnSync;

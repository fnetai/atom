// F5, F6: one process of a file that may run. Started with `bun`, Atom's caller and the
// file, in a folder of its own, so that nothing is fetched or installed and no file of
// settings is read from where it starts; with none of Atom's environment; with nothing to
// read and its output thrown away; and as the head of a group of processes of its own, so
// that ending it ends what it started.

import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawn } from "../../process/spawn";
import caller from "./caller.mjs" with { type: "text" };
import { GRACE_MS } from "./grace";

/** The names of what lies in a process's folder. */
export const FILE = "flow.js";
const CALLER = "caller.mjs";
const SETTINGS = "bunfig.toml";

export interface Process {
  pid: number;
  folder: string;
  /** A message for Atom's caller. */
  send(message: unknown): void;
  /**
   * F6: ends the process whole: it is told to end (`SIGTERM`), so that a flow can end what it started, what left its group
   * too; its group is ended (`SIGKILL`) when it has, or after `graceMs`. The process alone is told, and not its group: what a
   * flow ends itself would be told twice, and many a program takes the second for "now". To who asked for it the process is
   * gone at once: `exit` is called, and nothing it says after is passed on.
   */
  end(): void;
  /** F6: ends its group now, with no time to do so in order. */
  kill(): void;
  /** When it is gone, and its folder with it. */
  ended: Promise<void>;
}

/**
 * F5, F6 (#262): removes a flow's folder (or a stale entry in `running`), even when a flow made
 * subdirectories inside it read-only (`0o500`/`0o000`). Makes only real directories strictly inside
 * `target` owner-writable (`0o700`) via `lstatSync` — never following or `chmod`ing any symlink or
 * touching anything outside `target`.
 */
export function removeFlowDir(target: string): void {
  if (!isAbsolute(target)) return;
  const resolved = resolve(target);
  if (resolved === dirname(resolved)) return;
  let rootInfo;
  try {
    rootInfo = lstatSync(resolved);
  } catch {
    return;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    rmSync(resolved, { force: true });
    return;
  }
  const stack: string[] = [resolved];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let info;
    try {
      info = lstatSync(dir);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    if ((info.mode & 0o700) !== 0o700) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Best-effort; `rmSync` still attempts removal.
      }
    }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const child = join(dir, name);
      let childInfo;
      try {
        childInfo = lstatSync(child);
      } catch {
        continue;
      }
      if (childInfo.isSymbolicLink()) continue;
      if (childInfo.isDirectory()) stack.push(child);
    }
  }
  rmSync(resolved, { recursive: true, force: true });
}

/**
 * F5: the folder, which only the account can open: the file under a name of Atom's own,
 * Atom's caller, an empty `bunfig`, and an empty `package.json` and `tsconfig.json` so that
 * those of the folders above say nothing of it.
 */
function laid(folder: string, code: Uint8Array): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // The mode a folder is made with is cut by the process's mask: said again, it is as it is to be.
  chmodSync(folder, 0o700);
  for (const [name, content] of [[FILE, code], [CALLER, caller], [SETTINGS, ""], ["package.json", "{}"], ["tsconfig.json", "{}"]] as const) writeFileSync(join(folder, name), content, { mode: 0o600 });
}

export interface ProcessExitInfo {
  readonly exitCode: number | null;
  readonly signal: string | null;
}

/**
 * Starts it. `message` is called with each message of the process, `exit` once when it is
 * gone or told to end (releasing pool slots immediately per F6), and optional `afterRootExit`
 * runs after the root OS process has exited and its process group received `SIGKILL` — strictly
 * before `removeFlowDir(folder)` and before `ended` settles (`PT3`).
 */
export function startProcess(
  folder: string,
  code: Uint8Array,
  on: {
    message(message: unknown): void;
    exit(info?: ProcessExitInfo): void;
    afterRootExit?(info: ProcessExitInfo): void | Promise<void>;
  },
  graceMs = GRACE_MS,
): Process {
  laid(folder, code);
  let gone: () => void = () => {};
  let exited = false;
  let ending = false;
  let grace: ReturnType<typeof setTimeout> | null = null;
  let left = false;
  const leave = (info?: ProcessExitInfo) => {
    if (left) return;
    left = true;
    on.exit(info);
  };
  const ended = new Promise<void>(resolve => (gone = resolve));
  const finishFolderAndSettle = () => {
    try {
      removeFlowDir(folder);
    } catch {
      // What it left may still refuse to go: it is gone all the same, and who waits for it is told.
    }
    gone();
  };
  const child = spawn([process.execPath, "--no-install", "--no-env-file", `--config=${join(folder, SETTINGS)}`, join(folder, CALLER), join(folder, FILE)], {
    cwd: folder,
    // None of Atom's environment: that folder as its home, what makes a compiled Atom start as `bun` itself, and no cache of
    // what Bun makes of a file it runs: Bun writes one into the home for every file of more than a few kilobytes, and a folder
    // that is made for one process and goes with it has no later start to read it.
    env: { HOME: folder, BUN_BE_BUN: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    serialization: "json",
    detached: true,
    ipc: message => {
      if (!ending) on.message(message);
    },
    onExit: (_proc, exitCode, signalCode) => {
      // F6: ended whole, however it ended: what it started itself goes with it. Its group keeps its number while one of it lives, so this ends no other's.
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Nothing of it was left.
      }
      exited = true;
      if (grace !== null) clearTimeout(grace);
      const info: ProcessExitInfo = {
        exitCode: typeof exitCode === "number" ? exitCode : null,
        signal: typeof signalCode === "string" ? signalCode : null,
      };
      leave(info);
      if (on.afterRootExit !== undefined) {
        // PT3: run whole-tree cleanup strictly after F6 finishes the root and strictly before
        // removing the process folder and settling `ended`.
        void Promise.resolve()
          .then(() => on.afterRootExit!(info))
          .catch(() => {})
          .finally(finishFolderAndSettle);
      } else {
        finishFolderAndSettle();
      }
    },
  });
  const kill = () => {
    // Once it is gone, its number may be another process's: nothing is ended by it then.
    if (exited) return;
    try {
      // The whole group: the process is its head.
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  return {
    pid: child.pid,
    folder,
    send(message) {
      try {
        child.send(message);
      } catch {
        // It went meanwhile: its exit says so.
      }
    },
    end() {
      if (exited || ending) return;
      ending = true;
      child.kill("SIGTERM");
      grace = setTimeout(kill, graceMs);
      // Not within this call: who ends it says first that it did.
      queueMicrotask(() => leave());
    },
    kill,
    ended,
  };
}

/** F6: the processes on their way out: so many at most, and waited for when Atom stops. */
export interface Endings {
  /** Ends it, and with it, at once, the one that is on its way out longest where there are more than so many. */
  end(process: Process | null): void;
  /** When every one of them is gone. */
  gone(): Promise<void>;
}

export function endings(most: number): Endings {
  const going = new Set<Process>();
  return {
    end(process) {
      if (process === null || going.has(process)) return;
      going.add(process);
      void process.ended.then(() => going.delete(process));
      process.end();
      let over = going.size - most;
      for (const first of going) {
        if (over-- <= 0) break;
        first.kill();
      }
    },
    async gone() {
      while (going.size > 0) await Promise.all([...going].map(one => one.ended));
    },
  };
}

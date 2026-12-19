// SR5: post-commit and startup sweeper for `atom_text`. When a type's `search` paths change (or
// when an Atom starts and finds a sweep another Atom left), sweeps pending types asynchronously
// in bounded transactions (<= 1,000 atoms, <= 4 MiB text, <= 64 MiB docs), yielding before and
// between transactions so requests and startup are never blocked.

import { AtomError } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import type { Log } from "../serve";

export interface Sweeper {
  /** Schedules an async sweep pass if not already running. */
  kick(): void;
  /** Waits until no sweep work is pending or in flight. */
  drain(): Promise<void>;
  /** Stops scheduling further sweep batches before the kernel closes. */
  stop(): Promise<void>;
}

const BUSY_WAIT_MS = 50;

export function openSweeper(kernel: Kernel, log: Log): Sweeper {
  let stopped = false;
  let running = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wakePause: (() => void) | null = null;
  let waiters: (() => void)[] = [];
  let inFlight: Promise<void> | null = null;

  const finishWaiters = () => {
    const list = waiters;
    waiters = [];
    for (const resolve of list) resolve();
  };

  const pause = (ms: number): Promise<void> =>
    new Promise(resolve => {
      if (stopped) return resolve();
      wakePause = () => {
        wakePause = null;
        resolve();
      };
      timer = setTimeout(() => {
        timer = null;
        const done = wakePause;
        wakePause = null;
        done?.();
      }, ms);
      timer.unref();
    });

  const run = async (): Promise<void> => {
    running = true;
    try {
      // Yield before the first batch so neither `start()` nor a type-change write blocks synchronously.
      await pause(0);
      while (!stopped && again) {
        again = false;
        let more = false;
        try {
          more = (await kernel.sweepBatch()).more;
        } catch (error) {
          if (error instanceof AtomError && error.code === "store.closed") break;
          if (error instanceof AtomError && error.code === "store.busy") {
            again = true;
            await pause(BUSY_WAIT_MS);
            continue;
          }
          log.error("search text sweep failed", error);
          break;
        }
        if (more) {
          again = true;
          await pause(0);
        }
      }
    } finally {
      running = false;
      finishWaiters();
    }
  };

  const kick = () => {
    if (stopped) return;
    again = true;
    if (!running) {
      const p = run().finally(() => {
        if (inFlight === p) inFlight = null;
      });
      inFlight = p;
    }
  };

  const unsubscribe = kernel.onTypeChange(kick);
  // SR5: an Atom that starts finishes any sweep another Atom left (scheduled asynchronously).
  kick();

  return {
    kick,
    async drain() {
      if (stopped) return;
      if (!running && (await kernel.sweepPending()).length > 0) kick();
      if (stopped || !running) return;
      await new Promise<void>(resolve => waiters.push(resolve));
    },
    async stop() {
      stopped = true;
      again = false;
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const wake = wakePause;
      wakePause = null;
      wake?.();
      finishWaiters();
      if (inFlight !== null) await inFlight.catch(() => {});
    },
  };
}

// F6: how a process of a flow is ended: told to (`SIGTERM`), given a bounded time to end what it started, and then ended
// (`SIGKILL`); and how many are on their way out at once. On processes themselves; through Atom in `flows-run.test.ts`.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GRACE_MS } from "./flows/grace";
import { endings, startProcess, type Process } from "./flows/process";
import { endProcessTree } from "../process/end";
import { openLinuxReaper } from "../process/linux-reaper";
import { openProcessLedger } from "../process/records";
import { openTreeFollower } from "../process/tree";

const root = realpathSync(mkdtempSync(join(tmpdir(), "atom-ending-test-")));
const started: Process[] = [];
const children: number[] = [];

afterAll(async () => {
  for (const one of started) one.kill();
  for (const pid of children) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It is gone.
    }
  }
  await Promise.all(started.map(one => one.ended));
  rmSync(root, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(holds: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (holds()) return true;
    await Bun.sleep(10);
  }
  return holds();
}

/** What a file does when it is loaded: a child in its group, one in a group of its own, and what it does when told to end. */
const file = (told: string, said: string) => `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const inside = spawn("sleep", ["300"], { stdio: "ignore" });
const apart = spawn("sleep", ["300"], { stdio: "ignore", detached: true });
${told}
writeFileSync(${JSON.stringify(said)}, JSON.stringify([inside.pid, apart.pid]));
export default class Engine {}
`;
const ORDERLY = `process.on("SIGTERM", () => { process.send({ late: true }); process.kill(-apart.pid, "SIGTERM"); apart.on("exit", () => process.exit(0)); });`;
const STUBBORN = `process.on("SIGTERM", () => { process.send({ late: true }); });`;

let made = 0;
interface Tried {
  process: Process;
  inside: number;
  apart: number;
  heard: unknown[];
  exits: () => number;
}
async function tried(told: string, graceMs?: number, parentDir = root): Promise<Tried> {
  const name = `one-${++made}`;
  const said = join(root, `${name}.json`);
  const heard: unknown[] = [];
  let exits = 0;
  const one = startProcess(join(parentDir, name), new TextEncoder().encode(file(told, said)), { message: message => heard.push(message), exit: () => exits++ }, graceMs);
  started.push(one);
  expect(await until(() => heard.length === 1 && existsSync(said))).toBe(true);
  const [inside, apart] = JSON.parse(readFileSync(said, "utf8")) as [number, number];
  children.push(inside, apart);
  expect([alive(one.pid), alive(inside), alive(apart)]).toEqual([true, true, true]);
  return { process: one, inside, apart, heard, exits: () => exits };
}

describe("flows: how a process is ended (F6)", () => {
  test("F6 a process told to end ends what it started, what left its group too, and is gone before its time is over", async () => {
    const one = await tried(ORDERLY);
    const began = Date.now();
    one.process.end();
    one.process.end();
    // To who asked it is gone at once, but not within the call; it is told once.
    expect(one.exits()).toBe(0);
    await Promise.resolve();
    expect(one.exits()).toBe(1);
    await one.process.ended;
    expect(Date.now() - began).toBeLessThan(GRACE_MS / 2);
    expect(await until(() => !alive(one.process.pid) && !alive(one.inside) && !alive(one.apart))).toBe(true);
    expect(existsSync(one.process.folder)).toBe(false);
    // What it said after it was told is not passed on.
    expect([one.heard, one.exits()]).toEqual([[{ ready: true }], 1]);
  });

  test("F6 the process alone is told: what it ends itself is not told twice", async () => {
    const told = join(root, "told");
    // A program in the group that writes down each time it is told, and a flow that tells it once, waits for it a little and ends.
    const one = await tried(`
const heeds = spawn("/bin/sh", ["-c", ${JSON.stringify(`trap 'echo told >> ${told}' TERM; while :; do sleep 0.02; done`)}], { stdio: "ignore" });
process.on("SIGTERM", () => { heeds.kill("SIGTERM"); setTimeout(() => process.exit(0), 400); });
await new Promise(resolve => setTimeout(resolve, 200));`);
    one.process.end();
    await one.process.ended;
    expect(readFileSync(told, "utf8")).toBe("told\n");
  });

  test("F6 one that does not end in its time is ended with its group; what left the group and it did not end itself stays", async () => {
    const one = await tried(STUBBORN, 400);
    const began = performance.now();
    one.process.end();
    await Bun.sleep(150);
    expect(alive(one.process.pid)).toBe(true);
    await one.process.ended;
    expect(performance.now() - began).toBeGreaterThanOrEqual(390);
    expect(await until(() => !alive(one.process.pid) && !alive(one.inside))).toBe(true);
    // The wall: Atom ends a group. Nothing here says who started what left it.
    expect(alive(one.apart)).toBe(true);
    process.kill(one.apart, "SIGKILL");
  });

  test("F5 F6 (#262) read-only subdirs inside a process folder are removed on exit without following symlinks; a folder whose parent refuses removal still ends cleanly", async () => {
    const outside = mkdtempSync(join(tmpdir(), "atom-ending-outside-"));
    const outsideFile = join(outside, "kept");
    const lockedParent = join(root, "locked-parent");
    try {
      writeFileSync(outsideFile, "untouched", { mode: 0o400 });
      chmodSync(outside, 0o500);

      // 1. A flow that creates a 0o500 subdir + a symlink to a 0o500 outside dir has its folder removed on exit without touching the symlink target.
      const one = await tried(
        `import { chmodSync, mkdirSync, symlinkSync } from "node:fs"; mkdirSync("kept"); writeFileSync("kept/file", "1"); symlinkSync(${JSON.stringify(outside)}, "kept/link"); chmodSync("kept", 0o500);`,
      );
      const leaving = endings(1);
      leaving.end(one.process);
      await leaving.gone();
      expect([one.exits(), alive(one.process.pid), existsSync(one.process.folder)]).toEqual([1, false, false]);
      expect(statSync(outside).mode & 0o777).toBe(0o500);
      expect(readFileSync(outsideFile, "utf8")).toBe("untouched");

      // 2. When the parent directory itself is 0o500 (outside target), the folder cannot be unlinked, yet the process still ends and notifies waiters.
      mkdirSync(lockedParent, { recursive: true, mode: 0o700 });
      const stuck = await tried("", undefined, lockedParent);
      chmodSync(lockedParent, 0o500);
      const leavingStuck = endings(1);
      leavingStuck.end(stuck.process);
      await leavingStuck.gone();
      expect([stuck.exits(), alive(stuck.process.pid), existsSync(stuck.process.folder)]).toEqual([1, false, process.getuid?.() !== 0]);
    } finally {
      try {
        chmodSync(lockedParent, 0o700);
      } catch {}
      try {
        chmodSync(outside, 0o700);
      } catch {}
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("F6 so many are on their way out at once: one more ends the oldest of them now; who waits for them waits for all", async () => {
    const leaving = endings(2);
    const all = [await tried(STUBBORN, 1200), await tried(STUBBORN, 1200), await tried(STUBBORN, 1200)];
    const pids = () => all.map(one => alive(one.process.pid));
    leaving.end(null);
    leaving.end(all[0]!.process);
    leaving.end(all[1]!.process);
    await Bun.sleep(150);
    expect(pids()).toEqual([true, true, true]);
    leaving.end(all[2]!.process);
    await all[0]!.process.ended;
    expect(pids()).toEqual([false, true, true]);
    await leaving.gone();
    expect(pids()).toEqual([false, false, false]);
  });

  test("PT3 F6: descendants stay untouched during F6 grace; PT3 ends detached setsid child after grace and removes folder only after PT3 finishes", async () => {
    const ledger = openProcessLedger();
    const follower = openTreeFollower({ ledger, scheduleTimers: false });
    const reaper = openLinuxReaper({
      throttleMs: 10,
      isTrackedDescendant: pid => follower.isTrackedDescendant(pid),
    });
    const name = `pt3-grace-${++made}`;
    const said = join(root, `${name}.json`);
    const folder = join(root, name);
    const heard: unknown[] = [];
    let folderExistedDuringPt3 = false;
    let recId = "";
    const one = startProcess(
      folder,
      new TextEncoder().encode(file(STUBBORN, said)),
      {
        message: m => heard.push(m),
        exit: () => {},
        async afterRootExit() {
          folderExistedDuringPt3 = existsSync(folder);
          await endProcessTree({ recordId: recId, tree: follower });
          follower.untrack(recId);
          reaper.trigger();
        },
      },
      350,
    );
    started.push(one);
    try {
      expect(await until(() => heard.length === 1 && existsSync(said))).toBe(true);
      const [inside, apart] = JSON.parse(readFileSync(said, "utf8")) as [number, number];
      children.push(inside, apart);

      recId = ledger.start({
        kind: "flow",
        sources: [{ entry: "e1", version: "1.0.0" }],
        file: "flow.js",
        first: { kind: "run", id: "pt3-f6" },
        started: Date.now(),
      });
      follower.track({ recordId: recId, rootPid: one.pid, folder });
      expect(follower.lookNow(recId).some(d => d.pid === apart)).toBe(true);

      // Begin F6 grace (350 ms): during grace, the detached `apart` child MUST remain untouched!
      one.end();
      await Bun.sleep(150);
      expect(alive(one.pid)).toBe(true);
      expect(alive(apart)).toBe(true);

      // After F6 grace expires + PT3 completes: `apart` is gone, folder existed during PT3 and is gone now!
      await one.ended;
      reaper.sweep({ force: true });
      expect(folderExistedDuringPt3).toBe(true);
      expect(existsSync(folder)).toBe(false);
      expect(await until(() => !alive(one.pid) && !alive(inside) && !alive(apart))).toBe(true);
    } finally {
      follower.stop();
      reaper.stop();
    }
  });
});

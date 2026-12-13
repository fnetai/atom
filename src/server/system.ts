// A56: the systems Atom runs on: Linux, with the SQLite Bun brings, and macOS 15 (Sequoia) or later,
// the oldest macOS Apple still updates, whose own SQLite (3.43) it uses. Elsewhere it does not start,
// and says why: Atom is not held back by what an old system lacks, nor run where it is not tried.

import os from "node:os";

/** macOS 15 is Darwin 24. */
const DARWIN_LEAST = 24;

/** Why Atom does not start on this system, or null where it does. */
export function systemRefusal(platform: string = process.platform, kernel: string = os.release()): string | null {
  if (platform === "linux") return null;
  if (platform !== "darwin") return `Atom runs on Linux, and on macOS 15 (Sequoia) or later; this is ${platform}`;
  const major = Number(kernel.split(".")[0]);
  if (!Number.isInteger(major) || major < DARWIN_LEAST) return `Atom runs on macOS 15 (Sequoia) or later; this is Darwin ${kernel}`;
  return null;
}

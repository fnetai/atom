// The systems Atom runs on: Linux, with the SQLite Bun brings, and macOS 15 (Sequoia) or later,
// whose own SQLite (3.43) it uses. On an older macOS it does not start, and says why: the index of
// names needs what that SQLite has (SC13), and Atom is not held back by what an old system lacks.

import { release } from "node:os";

/** macOS 15 is Darwin 24. */
const DARWIN_LEAST = 24;

/** Why Atom does not start on this system, or null where it does. */
export function systemRefusal(platform: string = process.platform, kernel: string = release()): string | null {
  if (platform !== "darwin") return null;
  const major = Number(kernel.split(".")[0]);
  if (!Number.isInteger(major) || major < DARWIN_LEAST) return `Atom runs on macOS 15 (Sequoia) or later; this is Darwin ${kernel}`;
  return null;
}

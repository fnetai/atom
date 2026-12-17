// A56: the systems Atom runs on: Linux, with the SQLite Bun brings, and macOS 26 (Tahoe) or later
// on Apple silicon (required for FSKit's FSGenericURLResource/FSPathURLResource virtual mounts;
// ships SQLite 3.51+). Elsewhere it does not start, and says why: Atom is not held back by what an
// old system lacks, nor run where it is not tried.

import { readFileSync } from "node:fs";
import os from "node:os";

/** Shared minimum macOS version (DI6, DI15, A56) used by `release.json` `min_os` and `Info.plist` `LSMinimumSystemVersion`. */
export const MIN_MACOS_VERSION = "26.0";

/** macOS 26 (Tahoe) is Darwin 25; macOS 15 (Sequoia) is Darwin 24. */
const DARWIN_LEAST = 25;

/** Plain XML file stating macOS `ProductVersion` (no subprocess required). */
export const MACOS_SYSTEM_VERSION_PLIST = "/System/Library/CoreServices/SystemVersion.plist";

/** Valid `min_os` string shape in `release.json` (`MAJOR.MINOR` or `MAJOR.MINOR.PATCH`). */
export const MIN_OS_RE = /^\d+\.\d+(?:\.\d+)?$/;

const PLIST_PRODUCT_VERSION_RE = /<key>ProductVersion<\/key>\s*<string>(\d+(?:\.\d+){0,2})<\/string>/;

/** Extracts `ProductVersion` from a macOS `SystemVersion.plist` XML string, or null if absent/malformed. */
export function parseSystemVersionPlist(xml: string): string | null {
  const m = PLIST_PRODUCT_VERSION_RE.exec(xml);
  return m?.[1] ?? null;
}

/**
 * Maps a Darwin kernel release string (`os.release()`) to an approximate macOS version when
 * `SystemVersion.plist` cannot be read: Darwin 20..24 -> major - 9 (24 -> 15), Darwin 25 -> 26
 * (hypothetical 26 -> conservative 26), Darwin >= 27 -> major (Apple aligned Darwin to macOS at 27).
 */
export function darwinKernelToMacOSVersion(kernel: string): string | null {
  const parts = kernel.split(".");
  const major = Number(parts[0]);
  if (!Number.isInteger(major) || major < 20) return null;
  const macMajor = major >= 27 ? major : major >= 25 ? 26 : major - 9;
  const minor = parts.length > 1 && /^\d+$/.test(parts[1] ?? "") ? Number(parts[1]) : 0;
  return `${macMajor}.${minor}`;
}

/**
 * Reads the running macOS version directly from `/System/Library/CoreServices/SystemVersion.plist`
 * (`ProductVersion`), falling back to `darwinKernelToMacOSVersion(kernel)` only if the plist cannot be read.
 */
export function currentMacOSVersion(options: { plistPath?: string; kernel?: string } = {}): string | null {
  const plistPath = options.plistPath ?? MACOS_SYSTEM_VERSION_PLIST;
  try {
    const xml = readFileSync(plistPath, "utf8");
    const parsed = parseSystemVersionPlist(xml);
    if (parsed !== null) return parsed;
  } catch {
    // Fall back to kernel release mapping when SystemVersion.plist is absent or unreadable.
  }
  return darwinKernelToMacOSVersion(options.kernel ?? os.release());
}

/** Compares two dotted numeric OS version strings (`"26.0"`, `"27.3"`, `"15.4.1"`). */
export function compareOsVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function formatMinOsLabel(minOs: string): string {
  const parts = minOs.split(".").map(Number);
  if ((parts[1] ?? 0) === 0 && (parts[2] ?? 0) === 0) return String(parts[0]);
  return minOs;
}

/**
 * DI6, DI9, A56: checks whether the running OS satisfies a release target's `min_os` requirement.
 * When unmet, returns `{ ok: false, notice: "system.too_old", message }` so callers keep the working version.
 */
export function checkMinOsForTarget(options: {
  platform: string;
  target: string;
  minOs?: string;
  osVersion?: string | null;
  kernel?: string;
  plistPath?: string;
  nextVersion: string;
  currentVersion: string;
}): { ok: true } | { ok: false; notice: "system.too_old"; message: string } {
  if (!options.minOs || options.platform !== "darwin" || !options.target.startsWith("darwin-")) {
    return { ok: true };
  }
  const running =
    options.osVersion !== undefined
      ? options.osVersion
      : currentMacOSVersion({ plistPath: options.plistPath, kernel: options.kernel });
  if (running !== null && compareOsVersions(running, options.minOs) >= 0) {
    return { ok: true };
  }
  const minLabel = formatMinOsLabel(options.minOs);
  const tail =
    running !== null
      ? `This Mac has macOS ${running}, so avioos stays at ${options.currentVersion}.`
      : `avioos stays at ${options.currentVersion}.`;
  return {
    ok: false,
    notice: "system.too_old",
    message: `avioos ${options.nextVersion} needs macOS ${minLabel} or later. ${tail}`,
  };
}

/** Why Atom does not start on this system, or null where it does. */
export function systemRefusal(
  platform: string = process.platform,
  kernel: string = os.release(),
  arch: string = process.arch,
): string | null {
  if (platform === "linux") return null;
  if (platform !== "darwin") return `Atom runs on Linux, and on macOS 26 (Tahoe) or later on Apple silicon; this is ${platform}`;
  if (arch !== "arm64") return "avioos runs on Macs with Apple silicon.";
  const major = Number(kernel.split(".")[0]);
  if (!Number.isInteger(major) || major < DARWIN_LEAST) return "avioos needs macOS 26 or later.";
  return null;
}

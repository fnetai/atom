// DI5, DI10, DI13, DI15: macOS `avioos.app` bundle path resolution, designated `/usr/bin/codesign -R`
// verification, atomic directory exchange via JXA `renamex_np(..., RENAME_SWAP)`, APFS clone-on-rollback,
// LaunchServices registration (`lsregister`), and cross-process update locking.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CliError, EXIT_FAIL } from "./errors";
import { APPLE_TEAM_ID_RE, BUILTIN_APPLE_TEAM_ID } from "./keys";
import { dataDir, type EnvMap } from "./paths";
import type { CommandRunner } from "./service";
import type { ReleaseChannel } from "./version";

export const MACOS_BUNDLE_ID = "com.avioos.avioos";
export const MACOS_NOTIFY_BUNDLE_ID = "com.avioos.avioos.notify";
export const MACOS_VEC_BUNDLE_ID = "com.avioos.avioos.vec";
export type MacBundleId = typeof MACOS_BUNDLE_ID | typeof MACOS_NOTIFY_BUNDLE_ID | typeof MACOS_VEC_BUNDLE_ID;
export const MACOS_BUNDLE_NAME = "avioos.app";
/** AG15, DI15: nested macOS notification helper bundle inside `avioos.app`. */
export const MACOS_NOTIFY_HELPER_REL = join("Contents", "Helpers", "avioos-notify.app");
export const MACOS_NOTIFY_EXEC_REL = join(MACOS_NOTIFY_HELPER_REL, "Contents", "MacOS", "avioos-notify");
/** DI6, DI15: signed native vector-scan dylib sibling inside `avioos.app`. */
export const MACOS_VEC_DYLIB_REL = join("Contents", "Frameworks", "libavioos_vec.dylib");
/** DI15: hidden non-`.app` sibling backup directory so Finder/Spotlight/LaunchServices never see duplicates. */
export const MACOS_PREVIOUS_BUNDLE_NAME = ".avioos.previous";

export const MACOS_CODESIGN = "/usr/bin/codesign";
export const MACOS_LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
export const MACOS_LAUNCHCTL = "/bin/launchctl";
export const MACOS_OSASCRIPT = "/usr/bin/osascript";
export const MACOS_OPEN = "/usr/bin/open";
export const MACOS_CP = "/bin/cp";

/**
 * DI15: static JXA script invoking macOS `renamex_np(src, dst, RENAME_SWAP = 2)` over stdin
 * using explicit child environment variables (`AVIOOS_SWAP_SRC`, `AVIOOS_SWAP_DST`), avoiding
 * `bun:ffi` under Hardened Runtime (`com.apple.security.cs.allow-jit` alone) and keeping paths out of argv.
 */
export const JXA_RENAME_SWAP_SCRIPT = `ObjC.import("Foundation");
ObjC.import("stdlib");
ObjC.bindFunction("renamex_np", ["int", ["string", "string", "unsigned int"]]);
const env = $.NSProcessInfo.processInfo.environment;
const src = ObjC.unwrap(env.objectForKey("AVIOOS_SWAP_SRC"));
const dst = ObjC.unwrap(env.objectForKey("AVIOOS_SWAP_DST"));
if (!src || !dst || $.renamex_np(src, dst, 2) !== 0) $.exit(1);
`;

export interface MacBundleLayout {
  /** Containing directory of `avioos.app` (e.g. `~/Applications`). */
  bundleDir: string;
  /** Live bundle path (`<bundleDir>/avioos.app`). */
  bundlePath: string;
  /** Hidden non-`.app` rollback backup path (`<bundleDir>/.avioos.previous`). */
  prevBundlePath: string;
  /** Executable inside the bundle (`<bundleDir>/avioos.app/Contents/MacOS/avioos`). */
  binaryPath: string;
  /** Icon inside the bundle (`<bundleDir>/avioos.app/Contents/Resources/avioos.icns`). */
  iconPath: string;
}

/** Resolves symlinks on `execPath` if possible, falling back to `resolve(execPath)`. */
export function resolveRealExecPath(execPath: string): string {
  try {
    return realpathSync(execPath);
  } catch {
    return resolve(execPath);
  }
}

/**
 * DI15: identifies whether `execPath` (after `realpathSync`) runs from inside an `avioos.app` bundle
 * (`<bundleDir>/avioos.app/Contents/MacOS/avioos`). Returns null for bare binaries.
 */
export function resolveMacBundle(execPath: string): MacBundleLayout | null {
  const real = resolveRealExecPath(execPath);
  if (basename(real) !== "avioos") return null;
  const macosDir = dirname(real);
  if (basename(macosDir) !== "MacOS") return null;
  const contentsDir = dirname(macosDir);
  if (basename(contentsDir) !== "Contents") return null;
  const bundlePath = dirname(contentsDir);
  if (basename(bundlePath) !== MACOS_BUNDLE_NAME) return null;
  const bundleDir = dirname(bundlePath);
  return {
    bundleDir,
    bundlePath,
    prevBundlePath: join(bundleDir, MACOS_PREVIOUS_BUNDLE_NAME),
    binaryPath: real,
    iconPath: join(contentsDir, "Resources", "avioos.icns"),
  };
}

const HOMEBREW_CELLAR_BUNDLE_RE = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/avioos\/[^/]+\/(avioos\.app\/Contents\/MacOS\/avioos)$/;

/**
 * DI5, DI15: returns the executable path to write into a macOS launchd plist:
 * - Resolves symlinks first (`~/.local/bin/avioos` -> `~/Applications/avioos.app/Contents/MacOS/avioos`).
 * - For Homebrew Cellar installs, derives the Homebrew prefix strictly from `realExec` (never trusting
 *   `env.HOMEBREW_PREFIX`), maps to `<prefix>/opt/avioos/avioos.app/Contents/MacOS/avioos`, and uses
 *   that stable path ONLY after asserting `realpathSync(optPath) === realExec`.
 */
export function resolveStableLaunchdExecPath(execPath: string): string {
  const real = resolveRealExecPath(execPath);
  const m = HOMEBREW_CELLAR_BUNDLE_RE.exec(real);
  if (m !== null) {
    const optPath = `${m[1]}/opt/avioos/${m[2]}`;
    try {
      if (realpathSync(optPath) === real) return optPath;
    } catch {
      // Fall back to resolved Cellar path if opt symlink is absent.
    }
  }
  return real;
}

/** DI15: returns the bundle root (`.../avioos.app`) for a launchd `execPath` (preserving `opt/avioos`). */
export function bundlePathFromExec(execPath: string): string | null {
  const norm = resolve(execPath);
  if (
    basename(norm) === "avioos" &&
    basename(dirname(norm)) === "MacOS" &&
    basename(dirname(dirname(norm))) === "Contents" &&
    basename(dirname(dirname(dirname(norm)))) === MACOS_BUNDLE_NAME
  ) {
    return dirname(dirname(dirname(norm)));
  }
  return resolveMacBundle(execPath)?.bundlePath ?? null;
}

/**
 * DI15, AG15: builds the `/usr/bin/codesign -R` designated requirement for `channel` and `bundleId`.
 * - `stable` / `beta`: requires Apple Developer ID chain + `bundleId` + pinned `subject.OU`.
 * - `dev`: requires `identifier "<bundleId>"` (accepts ad-hoc dev bundles; never accepted by stable/beta).
 */
export function designatedRequirementFor(
  channel: ReleaseChannel,
  teamId: string = BUILTIN_APPLE_TEAM_ID,
  bundleId: MacBundleId = MACOS_BUNDLE_ID,
): string {
  if (bundleId !== MACOS_BUNDLE_ID && bundleId !== MACOS_NOTIFY_BUNDLE_ID && bundleId !== MACOS_VEC_BUNDLE_ID) {
    throw new CliError(
      "release.unsigned",
      `Unsupported macOS bundle identifier: ${String(bundleId)}`,
      { exitCode: EXIT_FAIL },
    );
  }
  if (channel === "dev") {
    return `=identifier "${bundleId}"`;
  }
  const cleanTeam = teamId.trim();
  if (!APPLE_TEAM_ID_RE.test(cleanTeam)) {
    throw new CliError(
      "release.unsigned",
      "Apple Developer ID Team ID is not configured in this build (BUILTIN_APPLE_TEAM_ID)",
      { exitCode: EXIT_FAIL },
    );
  }
  return (
    `=anchor apple generic and identifier "${bundleId}" ` +
    `and certificate 1[field.1.2.840.113635.100.6.2.6] ` +
    `and certificate leaf[field.1.2.840.113635.100.6.1.13] ` +
    `and certificate leaf[subject.OU] = "${cleanTeam}"`
  );
}

/**
 * Inspects nested `Contents/Helpers/avioos-notify.app` strictly without following symlinks:
 * - Returns `"absent"` ONLY when `Contents/Helpers` or `avioos-notify.app` is genuinely `ENOENT`.
 * - Returns `"present"` when every component (`bundlePath` -> `Contents` -> `Helpers` -> `avioos-notify.app`)
 *   is a real, user-owned, non-group/world-writable directory.
 * - Throws `release.unsigned` (fail closed) if any required or present component is a symlink,
 *   non-directory, owned by another user, or group/world-writable.
 */
function inspectNestedNotifyHelperForVerify(bundlePath: string): "present" | "absent" {
  const mustBeSafeDir = (p: string, label: string): void => {
    if (!isSafeOwnedBundleDir(p)) {
      throw new CliError("release.unsigned", `macOS bundle component ${label} (${p}) failed safety verification`, {
        exitCode: EXIT_FAIL,
      });
    }
  };
  const inspectOptionalDir = (p: string, label: string): "present" | "absent" => {
    let st;
    try {
      st = lstatSync(p);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return "absent";
      throw new CliError("release.unsigned", `macOS bundle component ${label} (${p}) could not be inspected`, {
        exitCode: EXIT_FAIL,
        cause: error,
      });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CliError("release.unsigned", `macOS bundle component ${label} (${p}) is not a real directory`, {
        exitCode: EXIT_FAIL,
      });
    }
    if (process.getuid && st.uid !== process.getuid()) {
      throw new CliError("release.unsigned", `macOS bundle component ${label} (${p}) belongs to another user`, {
        exitCode: EXIT_FAIL,
      });
    }
    if ((st.mode & 0o022) !== 0) {
      throw new CliError("release.unsigned", `macOS bundle component ${label} (${p}) is writable by group or others`, {
        exitCode: EXIT_FAIL,
      });
    }
    return "present";
  };

  mustBeSafeDir(bundlePath, "avioos.app");
  mustBeSafeDir(join(bundlePath, "Contents"), "avioos.app/Contents");
  if (inspectOptionalDir(join(bundlePath, "Contents", "Helpers"), "avioos.app/Contents/Helpers") === "absent") {
    return "absent";
  }
  return inspectOptionalDir(notifyHelperPathOf(bundlePath), "avioos-notify.app");
}

/**
 * DI15, AG15: verifies a macOS `avioos.app` bundle via absolute `/usr/bin/codesign --verify --deep --strict -R ...`,
 * and also verifies the nested `Contents/Helpers/avioos-notify.app` designated requirement when present
 * (failing closed on any symlinked, non-directory, or unsafe helper path).
 */
export function verifyMacBundleSignature(
  bundlePath: string,
  channel: ReleaseChannel,
  runner: CommandRunner,
  teamId?: string,
): void {
  const req = designatedRequirementFor(channel, teamId, MACOS_BUNDLE_ID);
  const res = runner(MACOS_CODESIGN, ["--verify", "--deep", "--strict", "-R", req, bundlePath]);
  if (res.exitCode !== 0) {
    throw new CliError(
      "release.unsigned",
      `macOS bundle signature verification failed for ${bundlePath}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      { exitCode: EXIT_FAIL },
    );
  }
  if (inspectNestedNotifyHelperForVerify(bundlePath) === "present") {
    const helperPath = notifyHelperPathOf(bundlePath);
    const helperReq = designatedRequirementFor(channel, teamId, MACOS_NOTIFY_BUNDLE_ID);
    const helperRes = runner(MACOS_CODESIGN, ["--verify", "--strict", "-R", helperReq, helperPath]);
    if (helperRes.exitCode !== 0) {
      throw new CliError(
        "release.unsigned",
        `macOS notification helper signature verification failed for ${helperPath}: ${helperRes.stderr.trim() || `exit ${helperRes.exitCode}`}`,
        { exitCode: EXIT_FAIL },
      );
    }
  }
}

/** Validates a real, user-owned directory (never a symlink) and optionally rejects group/world write bits. */
export function assertRealOwnedDir(dirPath: string, label: string, rejectGroupWorldWrite = false): void {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (error) {
    throw new CliError("settings.invalid", `${label} (${dirPath}) is missing`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError("settings.invalid", `${label} (${dirPath}) is not a real directory`, { exitCode: EXIT_FAIL });
  }
  if (process.getuid && st.uid !== process.getuid()) {
    throw new CliError("settings.invalid", `${label} (${dirPath}) belongs to another user`, { exitCode: EXIT_FAIL });
  }
  if (rejectGroupWorldWrite && (st.mode & 0o022) !== 0) {
    throw new CliError("settings.invalid", `${label} (${dirPath}) is writable by group or others`, { exitCode: EXIT_FAIL });
  }
}

/**
 * DI15: validates `bundleDir`, live `avioos.app`, optional `.avioos.previous`, and internal
 * `Contents/MacOS/avioos` components without following symlinks.
 */
export function assertSafeMacBundleTarget(layout: MacBundleLayout): void {
  assertRealOwnedDir(layout.bundleDir, "application directory", true);
  assertRealOwnedDir(layout.bundlePath, "avioos.app bundle");
  assertRealOwnedDir(join(layout.bundlePath, "Contents"), "avioos.app/Contents");
  assertRealOwnedDir(join(layout.bundlePath, "Contents", "MacOS"), "avioos.app/Contents/MacOS");
  const binStat = lstatSync(layout.binaryPath);
  if (binStat.isSymbolicLink() || !binStat.isFile()) {
    throw new CliError("settings.invalid", `${layout.binaryPath} is not a regular file`, { exitCode: EXIT_FAIL });
  }
  try {
    const prevStat = lstatSync(layout.prevBundlePath);
    if (prevStat.isSymbolicLink() || !prevStat.isDirectory()) {
      throw new CliError("settings.invalid", `${layout.prevBundlePath} is not a real directory`, { exitCode: EXIT_FAIL });
    }
    if (process.getuid && prevStat.uid !== process.getuid()) {
      throw new CliError("settings.invalid", `${layout.prevBundlePath} belongs to another user`, { exitCode: EXIT_FAIL });
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
}

/**
 * DI15: atomically exchanges two sibling directories (`srcDir` <-> `dstDir`) on macOS via
 * `/usr/bin/osascript -l JavaScript` calling `renamex_np(..., RENAME_SWAP = 2)` with paths passed
 * strictly through explicit child env vars. Falls back to safe two-step rename restoring on error.
 */
export function swapDirectoriesAtomic(srcDir: string, dstDir: string, runner: CommandRunner): void {
  const res = runner(MACOS_OSASCRIPT, ["-l", "JavaScript"], JXA_RENAME_SWAP_SCRIPT, {
    AVIOOS_SWAP_SRC: srcDir,
    AVIOOS_SWAP_DST: dstDir,
  });
  if (res.exitCode === 0) return;

  // Safe two-step rename fallback (for non-APFS volumes or mocked test runners without osascript).
  const tmpAside = join(dirname(dstDir), `.avioos.swap.${process.pid}.${randomBytes(6).toString("hex")}`);
  renameSync(dstDir, tmpAside);
  try {
    renameSync(srcDir, dstDir);
  } catch (error) {
    try {
      renameSync(tmpAside, dstDir);
    } catch {
      // Best-effort restore.
    }
    throw error;
  }
  try {
    renameSync(tmpAside, srcDir);
  } catch (error) {
    // Live swap already succeeded; try moving displaced bundle back if srcDir failed.
    rmSync(tmpAside, { recursive: true, force: true });
    throw error;
  }
}

/**
 * DI15: clones a bundle directory preserving permissions and code signatures using APFS copy-on-write
 * (`/bin/cp -cRp`), falling back to `/bin/cp -pR` on non-APFS volumes.
 */
export function cloneBundleDirectory(srcBundle: string, dstBundle: string, runner: CommandRunner): void {
  let res = runner(MACOS_CP, ["-cRp", srcBundle, dstBundle]);
  if (res.exitCode !== 0) {
    rmSync(dstBundle, { recursive: true, force: true });
    res = runner(MACOS_CP, ["-pR", srcBundle, dstBundle]);
  }
  if (res.exitCode !== 0) {
    rmSync(dstBundle, { recursive: true, force: true });
    throw new CliError(
      "server.failed",
      `failed to clone bundle ${srcBundle}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      { exitCode: EXIT_FAIL },
    );
  }
}

/** AG15, DI15: returns `<bundlePath>/Contents/Helpers/avioos-notify.app`. */
export function notifyHelperPathOf(bundlePath: string): string {
  return join(bundlePath, MACOS_NOTIFY_HELPER_REL);
}

/** AG15, DI15: returns `<bundlePath>/Contents/Helpers/avioos-notify.app/Contents/MacOS/avioos-notify`. */
export function notifyExecPathOf(bundlePath: string): string {
  return join(bundlePath, MACOS_NOTIFY_EXEC_REL);
}

function isSafeOwnedBundleDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.getuid && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * AG15, DI15: resolves and validates `avioos-notify` inside a real, user-owned, non-group/world-writable
 * `avioos.app` bundle without following symlinks. Returns `null` for bare binaries or missing/unsafe helpers.
 */
export function resolveSafeNotifyExecFromBundle(bundlePath: string): string | null {
  const dirs = [
    bundlePath,
    join(bundlePath, "Contents"),
    join(bundlePath, "Contents", "Helpers"),
    notifyHelperPathOf(bundlePath),
    join(notifyHelperPathOf(bundlePath), "Contents"),
    join(notifyHelperPathOf(bundlePath), "Contents", "MacOS"),
  ];
  for (const dir of dirs) {
    if (!isSafeOwnedBundleDir(dir)) return null;
  }
  const execPath = notifyExecPathOf(bundlePath);
  try {
    const st = lstatSync(execPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (process.getuid && st.uid !== process.getuid()) return null;
    if ((st.mode & 0o022) !== 0) return null;
    if ((st.mode & 0o100) === 0) return null;
    return execPath;
  } catch {
    return null;
  }
}

/** AG15, DI15: resolves a safe `avioos-notify` executable from the running `avioos` binary path (`process.execPath`). */
export function resolveSafeNotifyExec(execPath: string): string | null {
  const layout = resolveMacBundle(execPath);
  if (layout === null) return null;
  return resolveSafeNotifyExecFromBundle(layout.bundlePath);
}

function isSafeNotifyHelperBundle(bundlePath: string): boolean {
  return (
    isSafeOwnedBundleDir(bundlePath) &&
    isSafeOwnedBundleDir(join(bundlePath, "Contents")) &&
    isSafeOwnedBundleDir(join(bundlePath, "Contents", "Helpers")) &&
    isSafeOwnedBundleDir(notifyHelperPathOf(bundlePath))
  );
}

/**
 * DI5, DI15, AG15: best-effort LaunchServices registration for `avioos.app` and its nested
 * `Contents/Helpers/avioos-notify.app` (macOS does not auto-register nested `.app` helpers on
 * outer `lsregister -f`).
 */
export function registerBundleWithLaunchServices(bundlePath: string, runner: CommandRunner): void {
  try {
    runner(MACOS_LSREGISTER, ["-f", bundlePath]);
  } catch {
    // Non-fatal: LaunchServices registration is best-effort.
  }
  if (isSafeNotifyHelperBundle(bundlePath)) {
    try {
      runner(MACOS_LSREGISTER, ["-f", notifyHelperPathOf(bundlePath)]);
    } catch {
      // Non-fatal.
    }
  }
}

/** DI13, DI15, AG15: best-effort LaunchServices unregistration for nested helper and `avioos.app`. */
export function unregisterBundleWithLaunchServices(bundlePath: string, runner: CommandRunner): void {
  if (isSafeNotifyHelperBundle(bundlePath)) {
    try {
      runner(MACOS_LSREGISTER, ["-u", notifyHelperPathOf(bundlePath)]);
    } catch {
      // Non-fatal.
    }
  }
  try {
    runner(MACOS_LSREGISTER, ["-u", bundlePath]);
  } catch {
    // Non-fatal.
  }
}

/** AG15, DI13: best-effort clears delivered macOS notifications before uninstalling `avioos.app`. */
export function clearMacNotificationsOnUninstall(bundlePath: string, runner: CommandRunner): void {
  const helperExec = resolveSafeNotifyExecFromBundle(bundlePath);
  if (helperExec === null) return;
  try {
    runner(helperExec, ["--stdin"], JSON.stringify({ op: "clear-all" }));
  } catch {
    // Non-fatal: uninstall must proceed even if Notification Center is unavailable.
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === "EPERM";
  }
}

const STALE_LOCK_GRACE_MS = 2_000;
const STALE_REAP_GUARD_MS = 10_000;

interface UpdateLockHandle {
  lockPath: string;
  dev: number;
  ino: number;
}

function assertRealOwnedLockDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError("settings.invalid", `${dir} is not a real directory`, { exitCode: EXIT_FAIL });
  }
  const uid = process.getuid ? process.getuid() : st.uid;
  if (st.uid !== uid) {
    throw new CliError("settings.invalid", `${dir} is not owned by the current user`, { exitCode: EXIT_FAIL });
  }
  if ((st.mode & 0o022) !== 0) {
    throw new CliError("settings.invalid", `${dir} must not be writable by group or others`, { exitCode: EXIT_FAIL });
  }
}

function tryClaimLockFile(dir: string, lockPath: string): { dev: number; ino: number } {
  const tmpPath = join(dir, `.update.lock.${process.pid}.${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmpPath, "wx", 0o600);
  let dev: number;
  let ino: number;
  try {
    writeSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
    const st = fstatSync(fd);
    dev = st.dev;
    ino = st.ino;
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
    rmSync(tmpPath, { force: true });
    throw error;
  }
  closeSync(fd);

  try {
    // Atomic linkSync publishes an already-written, fsynced PID file (zero 0-byte creation window).
    linkSync(tmpPath, lockPath);
    return { dev, ino };
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

function inspectStaleLock(lockPath: string): { status: "retry" } | { status: "stale"; dev: number; ino: number } | { status: "busy" } {
  let st;
  try {
    st = lstatSync(lockPath);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { status: "retry" };
    return { status: "busy" };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { status: "busy" };
  if (Date.now() - st.mtimeMs < STALE_LOCK_GRACE_MS) return { status: "busy" };

  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8").trim();
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { status: "retry" };
    return { status: "busy" };
  }
  if (!/^\d+$/.test(raw)) return { status: "busy" };
  const holder = Number(raw);
  if (holder <= 0 || isPidAlive(holder)) return { status: "busy" };
  return { status: "stale", dev: st.dev, ino: st.ino };
}

function reapStaleLockSerialized(dir: string, lockPath: string, expectedDev: number, expectedIno: number): boolean {
  const reapDir = join(dir, "update.lock.reap");
  let acquiredReap = false;
  try {
    mkdirSync(reapDir, 0o700);
    acquiredReap = true;
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") return false;
    try {
      const rst = lstatSync(reapDir);
      if (rst.isDirectory() && !rst.isSymbolicLink() && Date.now() - rst.mtimeMs >= STALE_REAP_GUARD_MS) {
        rmdirSync(reapDir);
        mkdirSync(reapDir, 0o700);
        acquiredReap = true;
      }
    } catch {
      return false;
    }
  }
  if (!acquiredReap) return false;

  try {
    const cur = lstatSync(lockPath);
    if (cur.isFile() && !cur.isSymbolicLink() && cur.dev === expectedDev && cur.ino === expectedIno) {
      unlinkSync(lockPath);
      return true;
    }
    return false;
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT";
  } finally {
    try {
      rmdirSync(reapDir);
    } catch {
      // Ignore cleanup error.
    }
  }
}

function acquireUpdateLock(env: EnvMap, platform: NodeJS.Platform): UpdateLockHandle {
  const dir = dataDir(env, platform);
  assertRealOwnedLockDir(dir);
  const lockPath = join(dir, "update.lock");

  try {
    const claimed = tryClaimLockFile(dir, lockPath);
    return { lockPath, dev: claimed.dev, ino: claimed.ino };
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") throw error;
  }

  const check = inspectStaleLock(lockPath);
  if (check.status === "busy") {
    throw new CliError("store.busy", "another avioos update or rollback is already in progress", { exitCode: EXIT_FAIL });
  }
  if (check.status === "stale" && !reapStaleLockSerialized(dir, lockPath, check.dev, check.ino)) {
    throw new CliError("store.busy", "another avioos update or rollback is already in progress", { exitCode: EXIT_FAIL });
  }

  try {
    const claimed = tryClaimLockFile(dir, lockPath);
    return { lockPath, dev: claimed.dev, ino: claimed.ino };
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") {
      throw new CliError("store.busy", "another avioos update or rollback is already in progress", { exitCode: EXIT_FAIL });
    }
    throw error;
  }
}

function releaseUpdateLock(handle: UpdateLockHandle): void {
  try {
    const st = lstatSync(handle.lockPath);
    if (st.isFile() && !st.isSymbolicLink() && st.dev === handle.dev && st.ino === handle.ino) {
      unlinkSync(handle.lockPath);
    }
  } catch {
    // Already removed or replaced; never unlink another holder's lock.
  }
}

/**
 * DI10, DI15: acquires an exclusive cross-process lock (`<dataDir>/update.lock`) around
 * `performUpdate` and `performRollback` so concurrent CLI and web UI updates never race.
 */
export async function withUpdateLock<T>(
  env: EnvMap,
  platform: NodeJS.Platform,
  fn: () => Promise<T> | T,
): Promise<T> {
  const handle = acquireUpdateLock(env, platform);
  try {
    return await fn();
  } finally {
    releaseUpdateLock(handle);
  }
}

/** Synchronous variant of `withUpdateLock` for `performRollback`. */
export function withUpdateLockSync<T>(env: EnvMap, platform: NodeJS.Platform, fn: () => T): T {
  const handle = acquireUpdateLock(env, platform);
  try {
    return fn();
  } finally {
    releaseUpdateLock(handle);
  }
}

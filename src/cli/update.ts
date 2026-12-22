// DI10: one-step atomic update (`avioos update`) and rollback (`avioos rollback [--store]`).
// - Hard-links current binary to `avioos.previous`, stages new binary in same directory, re-verifies
//   SHA-256 on disk, and swaps atomically via one `renameSync` (never overwriting in place).
// - Restarts running local profiles (`launchctl kickstart -k` / `systemctl --user restart --no-block`).
// - Refuses Homebrew (`update.homebrew`) and managed/container (`update.managed`) installs.
// - `rollback --store` restores ST6 `.format-<n>.copy` backups only after explicit confirmation.

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isPostgresUrl } from "../kernel/pg-url";
import { FORMAT, peek } from "../kernel/store";
import {
  assertSafeMacBundleTarget,
  cloneBundleDirectory,
  MACOS_LAUNCHCTL,
  registerBundleWithLaunchServices,
  resolveMacBundle,
  swapDirectoriesAtomic,
  unregisterBundleWithLaunchServices,
  verifyMacBundleSignature,
  withUpdateLock,
  withUpdateLockSync,
} from "./bundle";
import { CliError, EXIT_FAIL } from "./errors";
import { type TrustRoots } from "./keys";
import { dailyLogger } from "../server/logs";
import { launchdLabel, systemdUnitName, type EnvMap } from "./paths";
import { listProfiles, type LocalProfile, type ProfileEnv } from "./profiles";
import {
  fetchBoundedHttps,
  isBundleTarget,
  sha256Hex,
  verifyAndExtractBundleZip,
  verifyAndUnpackArtifact,
  type ReleaseTarget,
} from "./release";
import {
  defaultCommandRunner,
  detachedCommand,
  findSelfStoppingProfile,
  needsLegacyPlistRefresh,
  queryServiceStatus,
  serviceInstalled,
  startService,
  secondsToStop,
  stopService,
  unsure,
  type CallerIdentityProbe,
  type CommandResult,
  type CommandRunner,
  writeLaunchdPlist,
  type ServiceContext,
} from "./service";
import type { UpdateStep } from "./update-says";
import { checkForUpdate, type UpdateNotice } from "./updates";
import type { ReleaseChannel } from "./version";
import { CLI_WORDS } from "./words";

/** DI10, DI15: detects whether `execPath` (after resolving symlinks) lies under a Homebrew prefix. */
export function isHomebrewPath(execPath: string, env: EnvMap = process.env): boolean {
  let real = execPath;
  try {
    real = realpathSync(execPath);
  } catch {
    // Keep provided path if unresolvable.
  }
  const prefixes = [
    "/opt/homebrew/",
    "/usr/local/Cellar/",
    "/usr/local/Caskroom/",
    "/usr/local/Homebrew/",
    "/home/linuxbrew/.linuxbrew/",
  ];
  const hbPrefix = env.HOMEBREW_PREFIX?.trim();
  if (hbPrefix && hbPrefix.startsWith("/")) {
    let norm = resolve(hbPrefix);
    try {
      norm = realpathSync(norm);
    } catch {
      // Keep resolved path.
    }
    if (norm !== "/") prefixes.push(`${norm}/`);
  }
  return prefixes.some(p => real.startsWith(p));
}

function isEnvFalse(val: string | undefined): boolean {
  const v = val?.trim().toLowerCase();
  return v === "no" || v === "false" || v === "0";
}

/** DI10, DI12: detects whether avioos is running inside a managed container environment. */
export function isManagedInstall(env: EnvMap = process.env): boolean {
  if (env.AVIOOS_MANAGED === "1" || env.AVIOOS_MANAGED === "yes") return true;
  if (isEnvFalse(env.AVIOOS_KEY_IN_ENVIRONMENT) && isEnvFalse(env.AVIOOS_UPDATES)) return true;
  if (existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return true;
  return false;
}

/** DI15: returns true when running on macOS from a bare binary outside `avioos.app`. */
export function isUnbundledMacBinary(platform: NodeJS.Platform, execPath: string): boolean {
  return platform === "darwin" && resolveMacBundle(execPath) === null;
}

/** Validates an installation binary path and its containing directory (refuses symlinks & world/group-writable dirs). */
function assertSafeBinaryTarget(execPath: string, prevPath: string): void {
  const dir = dirname(execPath);
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new CliError("settings.invalid", `${dir} is not a real directory`, { exitCode: EXIT_FAIL });
  }
  if ((dirStat.mode & 0o022) !== 0) {
    throw new CliError("settings.invalid", `${dir} is writable by group or others`, { exitCode: EXIT_FAIL });
  }
  if (process.getuid && dirStat.uid !== process.getuid()) {
    throw new CliError("settings.invalid", `${dir} belongs to another user`, { exitCode: EXIT_FAIL });
  }
  const execStat = lstatSync(execPath);
  if (execStat.isSymbolicLink() || !execStat.isFile()) {
    throw new CliError("settings.invalid", `${execPath} is not a regular file`, { exitCode: EXIT_FAIL });
  }
  try {
    const prevStat = lstatSync(prevPath);
    if (prevStat.isSymbolicLink() || !prevStat.isFile()) {
      throw new CliError("settings.invalid", `${prevPath} is not a regular file`, { exitCode: EXIT_FAIL });
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
}

/** Exclusively writes bytes with explicit mode, fsyncs, and optionally verifies SHA-256 via the same open descriptor. */
function stageFileExclusive(path: string, bytes: Uint8Array, mode: number, expectedSha?: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, "wx", mode);
    let written = 0;
    while (written < bytes.byteLength) {
      written += writeSync(fd, bytes, written, bytes.byteLength - written);
    }
    fsyncSync(fd);
    const stagedStat = fstatSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(path, mode);
    if (expectedSha !== undefined) {
      const verifyFd = openSync(path, "r");
      try {
        const verifyStat = fstatSync(verifyFd);
        if (!verifyStat.isFile() || verifyStat.dev !== stagedStat.dev || verifyStat.ino !== stagedStat.ino) {
          throw new CliError("release.digest", "staged binary changed on disk before rename", { exitCode: EXIT_FAIL });
        }
        const onDisk = new Uint8Array(readFileSync(verifyFd));
        if (sha256Hex(onDisk) !== expectedSha) {
          throw new CliError("release.digest", "staged binary SHA-256 verification failed before rename", { exitCode: EXIT_FAIL });
        }
      } finally {
        closeSync(verifyFd);
      }
    }
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    rmSync(path, { force: true });
    throw error;
  }
}

/** Detects the current machine's `ReleaseTarget` (matching `install.sh`, A56, and DI6). */
export function detectReleaseTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): ReleaseTarget {
  if (platform === "darwin") {
    if (arch === "arm64") return "darwin-arm64";
    throw new CliError("system.unsupported", "avioos runs on Macs with Apple silicon.", { exitCode: EXIT_FAIL });
  }
  if (arch !== "arm64" && arch !== "x64") {
    throw new CliError("system.unsupported", `unsupported architecture for updates: ${arch}`, { exitCode: EXIT_FAIL });
  }
  const normArch = arch;
  // Detect musl on Linux only when ld-musl-* is present AND no glibc ld-linux* loader exists in standard lib dirs.
  if (platform === "linux") {
    let hasMusl = false;
    let hasGlibc = false;
    for (const dir of ["/lib", "/lib64", "/lib/x86_64-linux-gnu", "/lib/aarch64-linux-gnu"]) {
      try {
        const libs = readdirSync(dir);
        if (libs.some(f => f.startsWith("ld-musl-"))) hasMusl = true;
        if (libs.some(f => f.startsWith("ld-linux"))) hasGlibc = true;
      } catch {
        // Directory absent.
      }
    }
    if (hasMusl && !hasGlibc) return normArch === "arm64" ? "linux-arm64-musl" : "linux-x64-musl";
    return normArch === "arm64" ? "linux-arm64" : "linux-x64";
  }
  throw new CliError("system.unsupported", `unsupported platform for updates: ${platform}`, { exitCode: EXIT_FAIL });
}

/** What the one who restarts a service is told: how long it may take, before it begins; and why it was refused. */
export interface RestartHears {
  before?: (seconds: number) => void;
  refused?: (reason: string) => void;
}

/**
 * DI10, DI15: restarts a running local profile asynchronously (refreshing older macOS plists first). `self`: asked by that
 * profile's own Atom, which launchd ends when its agent is unloaded, before it could load it again: its agent is written for
 * the next time it is loaded, and Atom is restarted with the one that is. launchctl returns when the old one is gone, and Atom
 * hears that it is to stop only while it waits for nothing: so nothing waits for that launchctl.
 */
export function restartRunningService(ctx: ServiceContext, profile: LocalProfile, self = false, hears: RestartHears = {}): boolean {
  const status = queryServiceStatus(ctx, profile);
  if (!status.running) return false;
  hears.before?.(secondsToStop(ctx, profile, status));
  const done = (res: CommandResult): boolean => {
    if (res.exitCode !== 0) hears.refused?.(res.stderr.trim() || `exit ${res.exitCode}`);
    return res.exitCode === 0;
  };
  if (ctx.platform === "darwin") {
    if (needsLegacyPlistRefresh(ctx, profile, status.exitTimeout)) {
      if (!self) {
        startService(ctx, profile);
        return true;
      }
      writeLaunchdPlist(ctx, profile);
    }
    const label = launchdLabel(profile.name);
    const again = ["kickstart", "-k", `gui/${ctx.uid}/${label}`];
    if (self) {
      // A runner that is not the real one is a test's, and what it is asked stays with it.
      const start = ctx.detached ?? (ctx.runner === defaultCommandRunner ? detachedCommand : ctx.runner);
      start(MACOS_LAUNCHCTL, again);
      return true;
    }
    return done(ctx.runner(MACOS_LAUNCHCTL, again));
  }
  if (ctx.platform === "linux") {
    const unit = systemdUnitName(profile.name);
    return done(ctx.runner("systemctl", ["--user", "restart", "--no-block", unit]));
  }
  return false;
}

/**
 * DI10: restarts each profile that runs, and says so as it begins. The program is the new one already, so one that is not
 * restarted keeps none of the others from it; it is named, as is one of which the service manager does not say whether it runs.
 */
export function restartEach(
  ctx: ServiceContext,
  locals: readonly LocalProfile[],
  say: (step: UpdateStep) => void,
  log: (profile: LocalProfile, line: string) => void = () => {},
): { restarted: string[]; notRestarted: string[] } {
  const restarted: string[] = [];
  const notRestarted: string[] = [];
  for (const p of locals) {
    let ran = false;
    let again = false;
    try {
      again = restartRunningService(ctx, p, false, {
        before: seconds => {
          ran = true;
          say({ at: "restarting", profile: p.name, seconds, waits: ctx.platform === "darwin" });
        },
        refused: reason => log(p, `system update: not restarted: ${reason}`),
      });
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      log(p, `system update: not restarted: ${error.message}`);
    }
    if (again) restarted.push(p.name);
    else if (ran || unsure(ctx, p, queryServiceStatus(ctx, p))) {
      notRestarted.push(p.name);
      say({ at: "not_restarted", profile: p.name, ran });
    }
  }
  return { restarted, notRestarted };
}

/** Atomically saves `execPath` as `avioos.previous` via hard link + rename. */
function hardLinkBackup(execPath: string, prevPath: string): void {
  const tmpPrev = `${prevPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    linkSync(execPath, tmpPrev);
    renameSync(tmpPrev, prevPath);
  } catch (error) {
    rmSync(tmpPrev, { force: true });
    throw error;
  }
}

export interface PerformUpdateContext {
  env: EnvMap;
  platform: NodeJS.Platform;
  arch?: string;
  target?: ReleaseTarget;
  /** Optional OS version override (e.g. `"15.4"`) for deterministic tests. */
  osVersion?: string;
  /** Optional Darwin kernel release override for deterministic tests. */
  kernel?: string;
  /** Optional `SystemVersion.plist` path override for deterministic tests. */
  plistPath?: string;
  execPath: string;
  currentVersion: string;
  binaryChannel: ReleaseChannel;
  serviceCtx: ServiceContext;
  profileEnv: ProfileEnv;
  roots?: TrustRoots;
  ca?: string;
  now?: () => Date;
  fetchBytes?: (url: string, maxBytes: number) => Promise<Uint8Array>;
  /** Override Homebrew/managed detection in tests. */
  isHomebrew?: boolean;
  isManaged?: boolean;
  /** Told each step as it begins, for a person who waits (`avioos update` at the command line). */
  onStep?: (step: UpdateStep) => void;
  /** Skip restarting profiles (used when caller triggers restart asynchronously). */
  deferRestart?: boolean;
  /** Override pinned Apple Developer ID Team ID in tests (DI15). */
  appleTeamId?: string;
}

export interface UpdateOutcome {
  updated: boolean;
  from: string;
  to: string;
  restarted: string[];
  /** The profiles that ran and were not restarted, and those of which the service manager did not say whether they run. */
  notRestarted?: string[];
  notice?: UpdateNotice;
  message?: string;
}

/**
 * DI10: performs a one-step verified update:
 * 1. Refuses Homebrew (`update.homebrew`) and managed (`update.managed`) installations.
 * 2. Verifies latest `release.json` + `.sig` (and `fresh.json`), downloads target `.gz` over HTTPS,
 *    verifies `.gz` SHA-256 & `unpacked_size` before unpacking.
 * 3. Writes unpacked binary beside `execPath`, re-verifies SHA-256 on disk, hard-links current binary
 *    to `avioos.previous`, and atomically renames new binary into `execPath`.
 * 4. Restarts every running local profile.
 */
/** DI5: appends a metadata-only operational line to a local profile's existing `logs/` folder without failing the command. */
function logProfileEvent(profile: LocalProfile, line: string, now?: () => Date): void {
  const logsDir = join(profile.dir, "logs");
  try {
    const st = lstatSync(logsDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    dailyLogger(logsDir, { echo: false, now }).info(line);
  } catch {
    // Missing logs/ folder or transient error must never abort update or rollback.
  }
}

export async function performUpdate(ctx: PerformUpdateContext): Promise<UpdateOutcome> {
  if (ctx.isHomebrew ?? isHomebrewPath(ctx.execPath, ctx.env)) {
    throw new CliError("update.homebrew", "This avioos is managed by Homebrew. Run `brew upgrade avioos` and then `avioos start` to update it.", {
      exitCode: EXIT_FAIL,
    });
  }
  if (ctx.isManaged ?? isManagedInstall(ctx.env)) {
    throw new CliError("update.managed", "avioos is managed externally (e.g. container image); update it through its runner", {
      exitCode: EXIT_FAIL,
    });
  }
  if (isUnbundledMacBinary(ctx.platform, ctx.execPath)) {
    throw new CliError(
      "update.reinstall",
      "Reinstall avioos once on this Mac to switch to the avioos app before updating (run install.sh).",
      { exitCode: EXIT_FAIL },
    );
  }

  return await withUpdateLock(ctx.env, ctx.platform, async () => {
    const say = ctx.onStep ?? (() => {});
    say({ at: "looking" });
    const check = await checkForUpdate({
      env: ctx.env,
      platform: ctx.platform,
      arch: ctx.arch,
      target: ctx.target,
      osVersion: ctx.osVersion,
      kernel: ctx.kernel,
      plistPath: ctx.plistPath,
      currentVersion: ctx.currentVersion,
      binaryChannel: ctx.binaryChannel,
      roots: ctx.roots,
      ca: ctx.ca,
      now: ctx.now,
      fetchBytes: ctx.fetchBytes,
      force: true,
    });

    if (check.available === null || check.verified === null) {
      return {
        updated: false,
        from: ctx.currentVersion,
        to: ctx.currentVersion,
        restarted: [],
        ...(check.notice !== undefined ? { notice: check.notice, message: check.message } : {}),
      };
    }

    const target = ctx.target ?? detectReleaseTarget(ctx.platform, ctx.arch);
    const entry = check.verified.manifest.files[target];
    if (!entry) {
      throw new CliError("release.digest", `release ${check.available.version} does not include target ${target}`, {
        exitCode: EXIT_FAIL,
      });
    }

    const came = (done: number) => say({ at: "downloading", done, total: entry.size });
    const fetcher =
      ctx.fetchBytes ??
      ((url: string, maxBytes: number) => fetchBoundedHttps(url, { maxBytes, userAgent: "avioos", ca: ctx.ca, onBytes: came }));

    say({ at: "found", version: check.available.version, current: ctx.currentVersion });
    came(0);
    const archiveBytes = await fetcher(entry.url, entry.size);
    came(archiveBytes.byteLength);
    say({ at: "checking" });

    if (ctx.platform === "darwin" || isBundleTarget(target)) {
      const layout = resolveMacBundle(ctx.execPath);
      if (layout === null) {
        throw new CliError(
          "update.reinstall",
          "Reinstall avioos once on this Mac to switch to the avioos app before updating (run install.sh).",
          { exitCode: EXIT_FAIL },
        );
      }
      assertSafeMacBundleTarget(layout);

      const stageDir = join(layout.bundleDir, `.avioos.stage.${process.pid}.${randomBytes(6).toString("hex")}`);
      mkdirSync(stageDir, { mode: 0o700 });
      chmodSync(stageDir, 0o700);
      try {
        const stagedApp = verifyAndExtractBundleZip(archiveBytes, entry, stageDir);
        verifyMacBundleSignature(stagedApp, ctx.binaryChannel, ctx.serviceCtx.runner, ctx.appleTeamId);

        say({ at: "placing" });
        // DI15: atomically exchange staged bundle <-> live avioos.app via JXA renamex_np (RENAME_SWAP).
        swapDirectoriesAtomic(stagedApp, layout.bundlePath, ctx.serviceCtx.runner);

        // Re-verify live bundle signature after swap; immediately restore previous bundle on failure.
        try {
          verifyMacBundleSignature(layout.bundlePath, ctx.binaryChannel, ctx.serviceCtx.runner, ctx.appleTeamId);
        } catch (verifyErr) {
          try {
            swapDirectoriesAtomic(stagedApp, layout.bundlePath, ctx.serviceCtx.runner);
          } catch {
            // Best-effort swap-back.
          }
          throw verifyErr;
        }

        // Move displaced previous bundle (now at `stagedApp`) into hidden `.avioos.previous`.
        if (existsSync(layout.prevBundlePath)) {
          swapDirectoriesAtomic(stagedApp, layout.prevBundlePath, ctx.serviceCtx.runner);
          // Old obsolete backup is now at `stagedApp` inside `stageDir` and cleaned up in `finally`.
        } else {
          renameSync(stagedApp, layout.prevBundlePath);
        }
        unregisterBundleWithLaunchServices(layout.prevBundlePath, ctx.serviceCtx.runner);
        registerBundleWithLaunchServices(layout.bundlePath, ctx.serviceCtx.runner);
      } finally {
        rmSync(stageDir, { recursive: true, force: true });
      }
    } else {
      const unpacked = verifyAndUnpackArtifact(archiveBytes, entry);
      const expectedUnpackedSha = sha256Hex(unpacked);

      const dir = dirname(ctx.execPath);
      const prevPath = join(dir, "avioos.previous");
      assertSafeBinaryTarget(ctx.execPath, prevPath);
      const stagingPath = join(dir, `.avioos.new.${process.pid}.${randomBytes(6).toString("hex")}`);

      say({ at: "placing" });
      try {
        // DI10: write exclusively with mode 0755, fsync, and re-verify SHA-256 on disk via fd before rename.
        stageFileExclusive(stagingPath, unpacked, 0o755, expectedUnpackedSha);
        // Hard-link current program to `avioos.previous` before atomic rename.
        hardLinkBackup(ctx.execPath, prevPath);
        renameSync(stagingPath, ctx.execPath);
      } catch (error) {
        rmSync(stagingPath, { force: true });
        throw error;
      }
    }

    const locals: LocalProfile[] = [];
    if (!ctx.deferRestart) {
      for (const p of listProfiles(ctx.profileEnv)) {
        if (p.kind !== "local") continue;
        logProfileEvent(p, `system update: ${ctx.currentVersion} -> ${check.available.version}`, ctx.now);
        locals.push(p);
      }
    }
    const { restarted, notRestarted } = restartEach(ctx.serviceCtx, locals, say, (p, line) => logProfileEvent(p, line, ctx.now));

    return {
      updated: true,
      from: ctx.currentVersion,
      to: check.available.version,
      restarted,
      ...(notRestarted.length > 0 ? { notRestarted } : {}),
      ...(check.notice !== undefined ? { notice: check.notice, message: check.message } : {}),
    };
  });
}

/** Finds the newest ST6 format-upgrade backup copy (`<store>.format-<n>.copy`) beside a profile's store. */
export function findLatestStoreCopy(storePath: string, maxFormat?: number): { path: string; format: number; mtime: Date } | null {
  const dir = dirname(storePath);
  const base = basename(storePath);
  if (!existsSync(dir)) return null;
  const prefix = `${base}.format-`;
  const suffix = ".copy";
  let best: { path: string; format: number; mtime: Date } | null = null;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const numStr = name.slice(prefix.length, -suffix.length);
    if (!/^\d+$/.test(numStr)) continue;
    const fmt = Number(numStr);
    if (maxFormat !== undefined && fmt > maxFormat) continue;
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (
        best === null ||
        st.mtimeMs > best.mtime.getTime() ||
        (st.mtimeMs === best.mtime.getTime() && fmt > best.format)
      ) {
        best = { path: full, format: fmt, mtime: st.mtime };
      }
    } catch {
      continue;
    }
  }
  return best;
}

/** DI10: how a store lies there. `unsure`: it is there, and what its format is could not be found out now (it is held, or may not be read). */
type Lies = { at: "format"; format: number } | { at: "gone" } | { at: "broken" } | { at: "unsure"; why: string };

/** How long a look at a store waits for one who holds it for a moment, as an Atom does that opens or closes it. */
const STORE_WAIT_MS = 2_000;

function whyUnread(code: string): string {
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) return "another program is using it";
  return code === "EACCES" || code === "EPERM" || code === "SQLITE_PERM" ? "you may not read it" : code;
}

function howStoreLies(storePath: string): Lies {
  try {
    const st = lstatSync(storePath);
    if (st.isSymbolicLink() || !st.isFile()) return { at: "unsure", why: "not a regular file" };
    // Its first page may still be in the log alone.
    if (st.size === 0) return (statSync(`${storePath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0 ? { at: "unsure", why: "half written" } : { at: "broken" };
    const format = peek(storePath, STORE_WAIT_MS);
    return format > 0 ? { at: "format", format } : { at: "broken" };
  } catch (error) {
    const code = String((error as { code?: unknown }).code);
    if (code === "ENOENT") return { at: "gone" };
    // Only what SQLite is certain of: a store that is busy, or that this user may not read, is a store with data in it.
    return code === "SQLITE_NOTADB" || code.startsWith("SQLITE_CORRUPT") ? { at: "broken" } : { at: "unsure", why: whyUnread(code) };
  }
}

/** Reads the SQLite store's ST4 `format` number (`PRAGMA user_version`, refusing symlinks). */
export function readStoreFormat(storePath: string): number | null {
  const lies = howStoreLies(storePath);
  return lies.at === "format" ? lies.format : null;
}

export interface RollbackContext {
  env: EnvMap;
  platform: NodeJS.Platform;
  execPath: string;
  currentVersion: string;
  /** Release channel of the running binary (required for macOS `/usr/bin/codesign -R`, DI15). */
  binaryChannel: ReleaseChannel;
  serviceCtx: ServiceContext;
  profileEnv: ProfileEnv;
  restoreStore: boolean;
  /** DI10: what the person was shown and agreed to put back (`rollbackStores`); absent where nobody was asked (`--json --yes`). */
  agreed?: readonly RollbackStore[];
  /** The profiles that run and that no service manager started (`avioos serve`): nothing here stops them or starts them. */
  byHand?: ReadonlySet<string>;
  /** Told each step as it begins, for a person who waits. */
  onStep?: (step: UpdateStep) => void;
  /** Optional version probe for previous binary (defaults to executing `<prev> --version --json`). */
  probeVersion?: (binPath: string) => string;
  /** Maximum store format supported by previous binary (defaults to current `FORMAT`). */
  previousMaxFormat?: number;
  now?: () => Date;
  isHomebrew?: boolean;
  isManaged?: boolean;
  /** Override pinned Apple Developer ID Team ID in tests (DI15). */
  appleTeamId?: string;
  /** Optional caller ancestry/cgroup probe override for DI10 (#285) tests. */
  caller?: CallerIdentityProbe;
}

export interface RestoredStore {
  profile: string;
  copied: Date;
}

export interface RollbackOutcome {
  from: string;
  to: string;
  store: "kept" | "put back";
  restarted: string[];
  restoredStores: RestoredStore[];
  off: Off;
}

function defaultProbeVersion(binPath: string, runner: CommandRunner): string {
  const res = runner(binPath, ["--version", "--json"]);
  if (res.exitCode === 0) {
    try {
      const parsed = JSON.parse(res.stdout) as { version?: string };
      if (typeof parsed.version === "string" && /^[0-9A-Za-z._-]{1,64}$/.test(parsed.version)) return parsed.version;
    } catch {
      // Fallback below.
    }
  }
  return "previous";
}

export function probePreviousFormat(binPath: string, runner: CommandRunner): number {
  const res = runner(binPath, ["--store-format"]);
  if (res.exitCode === 0) {
    const trimmed = res.stdout.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
  }
  return FORMAT;
}

/** Validates preconditions for `avioos rollback` before prompting the user (including macOS codesign pre-probe!). */
export function precheckRollback(
  ctx: Pick<RollbackContext, "env" | "execPath" | "binaryChannel" | "isHomebrew" | "isManaged"> &
    Partial<Pick<RollbackContext, "platform" | "serviceCtx" | "appleTeamId" | "onStep">>,
): string {
  if (ctx.isHomebrew ?? isHomebrewPath(ctx.execPath, ctx.env)) {
    throw new CliError("update.homebrew", "avioos was installed via Homebrew; roll back through Homebrew", { exitCode: EXIT_FAIL });
  }
  if (ctx.isManaged ?? isManagedInstall(ctx.env)) {
    throw new CliError("update.managed", "avioos is managed externally; roll back its image tag", { exitCode: EXIT_FAIL });
  }
  ctx.onStep?.({ at: "checking_previous" });
  const platform = ctx.platform ?? process.platform;
  if (platform === "darwin") {
    const layout = resolveMacBundle(ctx.execPath);
    if (layout === null) {
      throw new CliError(
        "update.reinstall",
        "Reinstall avioos once on this Mac to switch to the avioos app before rolling back (run install.sh).",
        { exitCode: EXIT_FAIL },
      );
    }
    assertSafeMacBundleTarget(layout);
    let prevStat;
    try {
      prevStat = lstatSync(layout.prevBundlePath);
    } catch {
      throw new CliError("settings.invalid", "no previous version found to roll back to", { exitCode: EXIT_FAIL });
    }
    if (!prevStat.isDirectory() || prevStat.isSymbolicLink()) {
      throw new CliError("settings.invalid", `${layout.prevBundlePath} is not a real directory`, { exitCode: EXIT_FAIL });
    }
    const prevBin = join(layout.prevBundlePath, "Contents", "MacOS", "avioos");
    let prevBinStat;
    try {
      prevBinStat = lstatSync(prevBin);
    } catch {
      throw new CliError("settings.invalid", `previous bundle is missing ${prevBin}`, { exitCode: EXIT_FAIL });
    }
    if (!prevBinStat.isFile() || prevBinStat.isSymbolicLink()) {
      throw new CliError("settings.invalid", `${prevBin} is not a regular file`, { exitCode: EXIT_FAIL });
    }
    // DI15: always verify previous bundle signature BEFORE executing `--version` / `--store-format` or swapping.
    const runner = ctx.serviceCtx?.runner ?? defaultCommandRunner;
    verifyMacBundleSignature(layout.prevBundlePath, ctx.binaryChannel, runner, ctx.appleTeamId);
    return prevBin;
  }

  const prevPath = join(dirname(ctx.execPath), "avioos.previous");
  let prevStat;
  try {
    prevStat = lstatSync(prevPath);
  } catch {
    throw new CliError("settings.invalid", "no previous version (avioos.previous) found to roll back to", { exitCode: EXIT_FAIL });
  }
  if (!prevStat.isFile() || prevStat.isSymbolicLink()) {
    throw new CliError("settings.invalid", `${prevPath} is not a regular file`, { exitCode: EXIT_FAIL });
  }
  assertSafeBinaryTarget(ctx.execPath, prevPath);
  return prevPath;
}

/** DI10: the profiles that are off after a rollback, by what a person does about it. */
export interface Off {
  /** Can be started. */
  start: string[];
  /** Has the newer program's store, with a copy from before it to put back. */
  newerStore: string[];
  /** Has the newer program's store, and no copy. */
  noCopy: string[];
  /** Not off: started by hand, and still the newer program (`RollbackContext.byHand`). */
  byHand: string[];
}

/** What is said of them, a line for each kind there is. */
export function offSaid(off: Off): string {
  return [
    off.start.length > 0 ? CLI_WORDS.profilesStopped(off.start) : "",
    off.newerStore.length > 0 ? CLI_WORDS.profilesNewerStore(off.newerStore) : "",
    off.noCopy.length > 0 ? CLI_WORDS.profilesNoCopy(off.noCopy) : "",
    off.byHand.length > 0 ? CLI_WORDS.profilesByHand(off.byHand) : "",
  ]
    .filter(line => line !== "")
    .join("\n");
}

/** A failure, and with it the profiles that are off. */
function withOff(error: unknown, off: Off): unknown {
  const said = offSaid(off);
  if (said === "") return error;
  const first = error instanceof CliError ? (error.detail ?? error.message) : error instanceof Error ? error.message : String(error);
  return new CliError(error instanceof CliError ? error.code : "server.failed", `${first}\n${said}`, { exitCode: EXIT_FAIL, cause: error });
}

/** DI10: refuses a store, or a copy of one, that is not what a rollback may put in place or replace. */
function assertStoreReplaceable(name: string, store: string, copy: string, maxFormat: number): void {
  const format = readStoreFormat(copy);
  if (format === null || format > maxFormat) {
    throw new CliError("settings.invalid", CLI_WORDS.rollbackCopyUnusable(name, copy), { exitCode: EXIT_FAIL });
  }
  const folder = lstatSync(dirname(store));
  if (folder.isSymbolicLink() || !folder.isDirectory()) {
    throw new CliError("settings.invalid", `${dirname(store)} is not a real directory`, { exitCode: EXIT_FAIL });
  }
  try {
    const stat = lstatSync(store);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CliError("settings.invalid", `${store} is not a regular file`, { exitCode: EXIT_FAIL });
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
}

/**
 * DI10: what `avioos rollback --store` does with one profile's data. `copy`: it is put back; `stays`: the older program can read
 * what is there; `newer`: it cannot, and there is no copy; `broken`: no program can, and there is no copy; `unread`: nobody can
 * tell, and there is no copy that could be put back; `elsewhere`: in PostgreSQL; `none`: there is neither a store nor a copy.
 */
export type RollbackStore = { name: string } & (
  /** `over`: what the copy is put in place of. */
  | { does: "copy"; copy: NonNullable<ReturnType<typeof findLatestStoreCopy>>; over: "newer" | "broken" | "gone" }
  | { does: "stays" | "newer" | "broken" | "unread" | "elsewhere" | "none"; copy: null }
);

/**
 * DI10: a store that the older program can read stays, whatever copy is beside it: putting that back would lose what was written
 * since. Where nobody can tell now and there is a copy, nothing is decided: it is refused.
 */
function rollbackStore(p: LocalProfile, maxFormat: number): RollbackStore {
  const { name, settings } = p;
  if (isPostgresUrl(settings.store)) return { name, does: "elsewhere", copy: null };
  const lies = howStoreLies(settings.store);
  if (lies.at === "format" && lies.format <= maxFormat) return { name, does: "stays", copy: null };
  const copy = findLatestStoreCopy(settings.store, maxFormat);
  if (lies.at === "unsure") {
    if (copy === null) return { name, does: "unread", copy: null };
    throw new CliError("server.failed", CLI_WORDS.rollbackStoreUnsure(name, settings.store, lies.why), { exitCode: EXIT_FAIL });
  }
  const over = lies.at === "format" ? "newer" : lies.at;
  if (copy === null) return { name, does: over === "gone" ? "none" : over, copy: null };
  assertStoreReplaceable(name, settings.store, copy.path, maxFormat);
  return { name, does: "copy", copy, over };
}

/** DI10: what `avioos rollback --store` would do with each local profile's data, for the question to the person. */
export function rollbackStores(profileEnv: ProfileEnv, maxFormat: number): RollbackStore[] {
  return listProfiles(profileEnv)
    .filter((p): p is LocalProfile => p.kind === "local")
    .map(p => rollbackStore(p, maxFormat));
}

/** Whether a person who was shown `was` agreed to `now` as well: never to a copy they were not shown, nor to it in place of something else. */
function asAgreed(was: RollbackStore | undefined, now: RollbackStore): boolean {
  if (now.does !== "copy") return !(was?.does === "stays" && now.does !== "stays");
  return was?.does === "copy" && was.over === now.over && was.copy.path === now.copy.path && was.copy.mtime.getTime() === now.copy.mtime.getTime();
}

/**
 * ST6, DI10: the copy in place of the store, by one rename. Its Atom is gone. What the store before had beside it goes first: the
 * log of one store beside another is taken for that one's own, also where this is cut off in between.
 */
function putStoreBack(store: string, copy: string): void {
  const staged = `${store}.restore-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    stageFileExclusive(staged, new Uint8Array(readFileSync(copy)), 0o600);
    for (const side of [`${store}-wal`, `${store}-shm`]) rmSync(side, { force: true });
    renameSync(staged, store);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

/**
 * DI10, DI15: puts the previous version back in place atomically and restarts compatible local profiles.
 * - On macOS: verifies `.avioos.previous` signature before probing, clones `.avioos.previous` into a `0700`
 *   staging dir (`/bin/cp -cRp`), verifies clone signature, swaps via `renamex_np`, re-verifies live bundle,
 *   and deletes the displaced bundle — keeping `.avioos.previous` intact so `rollback` -> `rollback --store` is idempotent.
 * - Without `--store`: leaves stores untouched; stops any profile whose store format is newer than
 *   the older program supports, and names it (`off`).
 * - With `--store` (after caller has verified typed `rollback` confirmation): stops every profile, and then restores the latest
 *   ST6 `<store>.format-<n>.copy` backup of each whose store the older program cannot read, before starting what was on. What
 *   would be put back then and was not shown (`agreed`) is refused.
 * - Whatever is stopped is stopped before the program is changed; where one does not stop, or the program cannot be changed,
 *   nothing is, and what was stopped is started again.
 */
export function performRollback(ctx: RollbackContext): RollbackOutcome {
  return withUpdateLockSync(ctx.env, ctx.platform, () => {
    // Said already, by the one who looked before asking the person.
    const prevBin = precheckRollback({ ...ctx, onStep: undefined });

    const targetVersion = ctx.probeVersion ? ctx.probeVersion(prevBin) : defaultProbeVersion(prevBin, ctx.serviceCtx.runner);
    const maxFormat = ctx.previousMaxFormat ?? probePreviousFormat(prevBin, ctx.serviceCtx.runner);

    const say = ctx.onStep ?? (() => {});
    // Where the wait is said before it, the service manager's own notice of it says nothing.
    const toldAlready: ServiceContext = { ...ctx.serviceCtx, notice: () => {} };
    say({ at: "going_back", version: targetVersion, current: ctx.currentVersion });
    // Everything is looked at first, and everything whose store is touched is stopped, before anything is changed.
    const plans = listProfiles(ctx.profileEnv)
      .filter((p): p is LocalProfile => p.kind === "local")
      .map(p => {
        // A first look, so that what cannot be put back is refused before anything is stopped.
        const store = ctx.restoreStore ? rollbackStore(p, maxFormat) : null;
        const format = store === null ? readStoreFormat(p.settings.store) : null;
        const status = queryServiceStatus(ctx.serviceCtx, p);
        const isUnsure = unsure(ctx.serviceCtx, p, status);
        const running = status.running;
        if (!isUnsure && store?.does === "copy" && ctx.byHand?.has(p.name)) throw new CliError("server.failed", CLI_WORDS.rollbackByHand(p.name), { exitCode: EXIT_FAIL });
        return { p, status, isUnsure, store, running, seconds: secondsToStop(ctx.serviceCtx, p, status), on: running || serviceInstalled(ctx.serviceCtx, p), tooNew: format !== null && format > maxFormat };
      });
    // DI10 (#285): refuse before `unsure` or stopping any profile if this rollback runs inside an avioos service it would stop
    // (a flow on Linux runs with a scrubbed env without systemd user bus, so `systemctl show` returns `unknown` while `/proc/self/cgroup` still identifies the unit).
    const willStop = plans.filter(plan => !(plan.store === null && !plan.tooNew) && !ctx.byHand?.has(plan.p.name));
    const inside = findSelfStoppingProfile(
      ctx.platform,
      willStop.map(plan => ({ profile: plan.p, status: plan.status })),
      ctx.caller,
    );
    if (inside !== null) {
      throw new CliError("server.failed", CLI_WORDS.rollbackFromInside(inside, ctx.restoreStore), { exitCode: EXIT_FAIL });
    }
    // One that may run, and would go on as the newer version, is not passed over.
    const unknownPlan = plans.find(plan => plan.isUnsure);
    if (unknownPlan !== undefined) {
      throw new CliError("server.failed", CLI_WORDS.serviceUnknown(unknownPlan.p.name), { exitCode: EXIT_FAIL });
    }
    const stopped: typeof plans = [];
    try {
      for (const plan of plans) {
        // With --store each one is stopped, also where its data stays: the newer version may be upgrading it at this moment, and only
        // a store that nobody writes says what it is.
        // One started by hand is no service's process: stopping its service would only turn that off.
        if ((plan.store === null && !plan.tooNew) || ctx.byHand?.has(plan.p.name)) continue;
        // Also one with no process right now: the new version may be failing, and be started again at any moment.
        stopped.push(plan);
        if (plan.on) say({ at: "stopping", profile: plan.p.name, seconds: plan.seconds });
        stopService(toldAlready, plan.p);
      }
      // Now that nobody writes them, it is decided what is put back.
      for (const plan of plans) {
        if (plan.store === null) continue;
        const now = rollbackStore(plan.p, maxFormat);
        if (ctx.agreed !== undefined && !asAgreed(ctx.agreed.find(one => one.name === plan.p.name), now)) {
          throw new CliError("confirm.missing", CLI_WORDS.rollbackStoreChanged(plan.p.name), { exitCode: EXIT_FAIL });
        }
        plan.store = now;
        plan.tooNew = now.does === "newer";
      }
      say({ at: "placing" });
      if (ctx.platform === "darwin") {
        const layout = resolveMacBundle(ctx.execPath)!;
        const stageDir = join(layout.bundleDir, `.avioos.rollback.${process.pid}.${randomBytes(6).toString("hex")}`);
        mkdirSync(stageDir, { mode: 0o700 });
        chmodSync(stageDir, 0o700);
        try {
          const stagedClone = join(stageDir, "avioos.app");
          cloneBundleDirectory(layout.prevBundlePath, stagedClone, ctx.serviceCtx.runner);
          chmodSync(stagedClone, 0o755);
          verifyMacBundleSignature(stagedClone, ctx.binaryChannel, ctx.serviceCtx.runner, ctx.appleTeamId);
          swapDirectoriesAtomic(stagedClone, layout.bundlePath, ctx.serviceCtx.runner);
          try {
            verifyMacBundleSignature(layout.bundlePath, ctx.binaryChannel, ctx.serviceCtx.runner, ctx.appleTeamId);
          } catch (verifyErr) {
            try {
              swapDirectoriesAtomic(stagedClone, layout.bundlePath, ctx.serviceCtx.runner);
            } catch {
              // Best-effort restore.
            }
            throw verifyErr;
          }
          registerBundleWithLaunchServices(layout.bundlePath, ctx.serviceCtx.runner);
        } finally {
          // Deletes the displaced bundle while keeping `.avioos.previous` intact (idempotent rollback!).
          rmSync(stageDir, { recursive: true, force: true });
        }
      } else {
        const dir = dirname(ctx.execPath);
        const staging = join(dir, `.avioos.rollback.${process.pid}.${randomBytes(6).toString("hex")}`);
        try {
          linkSync(prevBin, staging);
          chmodSync(staging, 0o755);
          renameSync(staging, ctx.execPath);
        } catch (error) {
          rmSync(staging, { force: true });
          throw error;
        }
      }
    } catch (error) {
      // Nothing was changed: what was stopped for it runs again as it did, or is named.
      const off: Off = { start: [], newerStore: [], noCopy: [], byHand: [] };
      for (const plan of stopped) {
        if (!plan.on) continue;
        say({ at: "starting", profile: plan.p.name });
        try {
          startService(ctx.serviceCtx, plan.p);
        } catch {
          off.start.push(plan.p.name);
        }
      }
      throw withOff(error, off);
    }

    const restarted: string[] = [];
    const restoredStores: RestoredStore[] = [];
    // What fails for one profile keeps none of the others from it: the first failure is told at the end, with who is off for it.
    let failed: unknown = null;
    const off: Off = { start: [], newerStore: [], noCopy: [], byHand: [] };

    for (const { p, store, on, running, tooNew } of plans) {
      const copy = store?.copy ?? null;
      if (ctx.byHand?.has(p.name)) {
        off.byHand.push(p.name);
        continue;
      }
      if (tooNew) {
        (ctx.restoreStore ? off.noCopy : off.newerStore).push(p.name);
        continue;
      }
      try {
        if (store === null) {
          const before = (seconds: number) => say({ at: "restarting", profile: p.name, seconds, waits: ctx.platform === "darwin" });
          const refused = (reason: string) => logProfileEvent(p, `system rollback: not restarted: ${reason}`, ctx.now);
          if (running) {
            if (restartRunningService(toldAlready, p, false, { before, refused })) {
              restarted.push(p.name);
            } else {
              off.start.push(p.name);
              failed ??= new CliError("server.failed", "avioos did not start again", { exitCode: EXIT_FAIL });
            }
            continue;
          }
          // On, and without a process: the newer version failed, and the service manager gave it up. The older one is started below.
        }
        if (copy !== null) {
          say({ at: "putting_store_back", profile: p.name, copied: copy.mtime });
          putStoreBack(p.settings.store, copy.path);
          restoredStores.push({ profile: p.name, copied: copy.mtime });
        }
        if (on) {
          say({ at: "starting", profile: p.name });
          startService(ctx.serviceCtx, p);
          restarted.push(p.name);
        } else if (store === null ? isPostgresUrl(p.settings.store) || existsSync(p.settings.store) : store.does !== "none") {
          // One without any data was never started: there is nothing to say of it.
          off.start.push(p.name);
        }
      } catch (error) {
        logProfileEvent(p, `system rollback: not started again: ${error instanceof Error ? error.message : String(error)}`, ctx.now);
        // One that had no process before is no worse off for this rollback: it is named, and the rollback is done.
        if (store !== null || running) failed ??= error;
        (copy !== null && !restoredStores.some(r => r.profile === p.name) ? off.newerStore : off.start).push(p.name);
      }
    }

    for (const p of listProfiles(ctx.profileEnv)) {
      if (p.kind !== "local") continue;
      logProfileEvent(p, `system rollback: ${ctx.currentVersion} -> ${targetVersion} (store=${restoredStores.some(r => r.profile === p.name) ? "put back" : "kept"})`, ctx.now);
    }
    if (failed !== null) throw withOff(failed, off);

    return {
      from: ctx.currentVersion,
      to: targetVersion,
      store: restoredStores.length > 0 ? "put back" : "kept",
      restarted,
      restoredStores,
      off,
    };
  });
}

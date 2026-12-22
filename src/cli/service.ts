// DI5: launchd (macOS) and systemd --user (Linux) service management for local avioos profiles.
// Uses injectable `CommandRunner` and `uid` so tests strictly operate inside temporary homes and
// never touch the user's real ~/Library/LaunchAgents or host launchctl/systemctl.

import { chmodSync, closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isRealOwnedDir, sweepCrashLeftovers, type SweepCrashResult } from "../process/crash";
import { readSelfAncestors, TREE_END_MS } from "../process/end";
import { isValidPid, spawn, spawnSync } from "../process/spawn";
import { GRACE_MS } from "../server/flows/grace";
import { READY_MS, STOP_MS } from "../server/flows/pool";
import { isObjectFilesUrl } from "../server/registry/files/object";
import { programTokenShape } from "../server/secrets";
import { FLOW_SECONDS, FLOW_SECONDS_AT_MOST, SHUTDOWN_SECONDS, SHUTDOWN_SECONDS_AT_MOST } from "../server/settings";
import { hasControlOrBidi } from "../server/signin/welcome";
import {
  bundlePathFromExec,
  MACOS_BUNDLE_ID,
  MACOS_LAUNCHCTL,
  MACOS_OPEN,
  MACOS_OSASCRIPT,
  registerBundleWithLaunchServices,
  resolveStableLaunchdExecPath,
} from "./bundle";
import { probeProfileRunning } from "./client";
import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import {
  launchAgentsDir,
  launchdLabel,
  launchdPlistPath,
  systemdUnitName,
  systemdUnitPath,
  systemdUserDir,
  validateProfileName,
  type EnvMap,
} from "./paths";
import type { LocalProfile, LocalProfileSettings } from "./profiles";
import { CLI_WORDS } from "./words";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  stdin?: string,
  extraEnv?: Record<string, string>,
) => CommandResult;

export interface ServiceContext {
  env: EnvMap;
  platform: NodeJS.Platform;
  /** Whole path to the `avioos` executable (`process.execPath` when compiled). */
  execPath: string;
  /** Numeric user ID for macOS `gui/<uid>`. */
  uid: number;
  /** Username for Linux `loginctl enable-linger <user>`. */
  user: string;
  runner: CommandRunner;
  /** Starts a command and does not wait for it, in a group of its own that outlives this program (`detachedCommand`). */
  detached?: (cmd: string, args: string[]) => void;
  /** Linux: whether systemd runs this system (for tests; else it is looked at). */
  systemd?: boolean;
  /** The time, and with it no sleep between two looks (for tests). */
  now?: () => number;
  /** Says something to a person who waits (the command line's; nobody waits for a server's). */
  notice?: (text: string) => void;
}

/** Starts a command that nothing here waits for and that goes on when this program ends. */
export function detachedCommand(cmd: string, args: string[]): void {
  spawn([cmd, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).unref();
}

export function defaultCommandRunner(
  cmd: string,
  args: string[],
  stdin?: string,
  extraEnv?: Record<string, string>,
): CommandResult {
  try {
    const ran = spawnSync([cmd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: stdin === undefined ? "ignore" : Buffer.from(stdin, "utf8"),
      ...(extraEnv !== undefined ? { env: { ...process.env, ...extraEnv } } : {}),
    });
    return {
      exitCode: ran.exitCode,
      stdout: ran.stdout.toString(),
      stderr: ran.stderr.toString(),
    };
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

function assertNoControlChars(value: string, label: string): void {
  if (value === "" || /[\0\r\n]/.test(value)) {
    throw new CliError("input.invalid", `${label} must not be empty or contain control characters`, { exitCode: EXIT_USAGE });
  }
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** What the closing of the store, and of all that is not waited for with a time of its own, may take beside the rest. */
const CLOSING_SECONDS = 5;
/** What systemd gives a service that says nothing. */
const SYSTEMD_STOP_SECONDS = 90;

/**
 * DI5, PT3: how long the service manager waits for the profile's Atom to end when it told it to, before it kills it: the requests on
 * their way (CL14), or a run a trigger or a wait began just before, which is waited for as long as it may take (F6, F10); then
 * the flows' processes (F6); then whole-tree cleanup (`PT3`, `TREE_END_MS` once since trees end in parallel); then the store.
 * launchd gives five seconds where nothing is said.
 */
export function stopSeconds(profile: LocalProfile): number {
  const said = (value: unknown, most: number, otherwise: number) => (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= most ? value : otherwise);
  const drain = said(profile.settings.shutdown_seconds, SHUTDOWN_SECONDS_AT_MOST, SHUTDOWN_SECONDS);
  const run = (READY_MS + STOP_MS) / 1000 + said(profile.settings.flow_seconds, FLOW_SECONDS_AT_MOST, FLOW_SECONDS);
  return Math.max(drain, run) + GRACE_MS / 1000 + TREE_END_MS / 1000 + CLOSING_SECONDS;
}

/**
 * DI5, DI15: renders the macOS launchd plist for `com.avioos.<profile>`.
 * Runs `<execPath> serve` with ONLY `AVIOOS_SETTINGS=<profile>/settings.json` in EnvironmentVariables
 * (never any key, token, password, or other `AVIOOS_` variable), `RunAtLoad`, `KeepAlive` on failure,
 * `ExitTimeOut` (`stopSeconds`), and `AssociatedBundleIdentifiers = ["com.avioos.avioos"]` so Login Items shows "avioos" with its icon.
 */
export function renderLaunchdPlist(profile: LocalProfile, execPath: string): string {
  assertNoControlChars(execPath, "executable path");
  assertNoControlChars(profile.settingsPath, "settings path");
  const label = launchdLabel(profile.name);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${MACOS_BUNDLE_ID}</string>
  </array>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(execPath)}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AVIOOS_SETTINGS</key>
    <string>${xmlEscape(profile.settingsPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ExitTimeOut</key>
  <integer>${stopSeconds(profile)}</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`;
}

/** Escapes a systemd `ExecStart=` argument (doubles `$` to prevent env expansion, plus `\`, `"`, `%`). */
function systemdExecQuote(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$");
  return `"${escaped}"`;
}

/** Escapes a systemd `Environment=` assignment (no `$` expansion in `Environment=`, escapes `\`, `"`, `%`). */
function systemdEnvQuote(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${escaped}"`;
}

/**
 * DI5: renders the Linux systemd user unit `avioos@<profile>.service`.
 * `KillMode=mixed`: Atom alone is told to stop, and ends its flows' processes itself, after the requests that are on their way
 * in them (F6, CL14); what is left when it is gone is killed.
 * Sets ONLY `AVIOOS_SETTINGS=<profile>/settings.json` in the service environment (never any key,
 * token, password, or other `AVIOOS_` variable), and sends stdout/stderr to null (never journald).
 */
export function renderSystemdUnit(profile: LocalProfile, execPath: string): string {
  validateProfileName(profile.name);
  assertNoControlChars(execPath, "executable path");
  assertNoControlChars(profile.settingsPath, "settings path");
  return `[Unit]
Description=avioos (${profile.name})
After=network.target

[Service]
Type=simple
ExecStart=${systemdExecQuote(execPath)} serve
Environment=${systemdEnvQuote(`AVIOOS_SETTINGS=${profile.settingsPath}`)}
StandardOutput=null
StandardError=null
Restart=on-failure
RestartSec=2
KillMode=mixed
TimeoutStopSec=${Math.max(SYSTEMD_STOP_SECONDS, stopSeconds(profile))}

[Install]
WantedBy=default.target
`;
}

export interface ServiceStartResult {
  unit: string;
  unitPath: string;
  /** On Linux when `loginctl enable-linger` could not be enabled, warns that the service stops at logout (DI5). */
  lingerWarning?: string;
}

export interface ServiceStatus {
  /** Whether there is a process of it, one that is ending too. */
  running: boolean;
  pid?: number;
  /** The service manager could not be asked, so that `running` says nothing. */
  unknown?: true;
  /** macOS: the seconds launchd gives it to stop, as the agent that is loaded says. */
  exitTimeout?: number;
}

/** How long the profile's Atom may take to end once it is told to: what the settings say, or the loaded agent, or systemd at least. */
export function secondsToStop(ctx: ServiceContext, profile: LocalProfile, status: ServiceStatus): number {
  return Math.max(stopSeconds(profile), status.exitTimeout ?? (ctx.platform === "linux" ? SYSTEMD_STOP_SECONDS : 0));
}

/** How long a person waits before they are told what for. */
const SILENT_MS = 2000;

/**
 * DI5: tells the service manager to stop the profile's Atom, which starts it no more by itself then, and waits until it is gone:
 * `bootout` may return while it is still ending, or refuse because it is ending already. It has the time of the agent that is
 * loaded, which may be another than the settings say now. One that is still there after it is a failure, and so is a service
 * that is installed and cannot be asked about: what comes next may take its store away.
 */
function unload(ctx: ServiceContext, profile: LocalProfile): void {
  const before = queryServiceStatus(ctx, profile);
  if (ctx.platform === "darwin") ctx.runner(MACOS_LAUNCHCTL, ["bootout", `gui/${ctx.uid}/${launchdLabel(profile.name)}`]);
  else ctx.runner("systemctl", ["--user", "stop", "--no-block", systemdUnitName(profile.name)]);
  if (unsure(ctx, profile, before)) throw new CliError("server.failed", CLI_WORDS.serviceUnknown(profile.name), { exitCode: EXIT_FAIL });
  const seconds = secondsToStop(ctx, profile, before);
  const now = ctx.now ?? Date.now;
  const began = now();
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  let told = false;
  // Looked at once more also where there was no process before: one that fails again and again may have been started in between.
  for (let status = queryServiceStatus(ctx, profile); status.running || unsure(ctx, profile, status); status = queryServiceStatus(ctx, profile)) {
    const waited = now() - began;
    if (waited > (seconds + 1) * 1000) throw new CliError("server.failed", CLI_WORDS.stillStopping(profile.name), { exitCode: EXIT_FAIL });
    if (!told && waited > SILENT_MS) {
      told = true;
      ctx.notice?.(CLI_WORDS.stopping(profile.name, seconds));
    }
    if (ctx.now === undefined) Atomics.wait(sleep, 0, 0, 100);
  }
}

/** Whether systemd runs this system, as systemd's own `sd_booted` tells. A runner that is not the real one is a test's, and says so itself. */
function systemdHere(ctx: ServiceContext): boolean {
  return ctx.systemd ?? (ctx.runner !== defaultCommandRunner || existsSync("/run/systemd/system"));
}

/** Nothing says whether it runs, though it may: it is installed, under a systemd that could not be asked. Without systemd nothing runs under it. */
export function unsure(ctx: ServiceContext, profile: LocalProfile, status: ServiceStatus): boolean {
  return status.unknown === true && systemdHere(ctx) && serviceInstalled(ctx, profile);
}

/** DI5: whether the profile's service is on: it runs, or the service manager starts it, at login or after a failure. `avioos stop` turns it off. */
export function serviceInstalled(ctx: ServiceContext, profile: LocalProfile): boolean {
  return existsSync(ctx.platform === "darwin" ? launchdPlistPath(profile.name, ctx.env) : systemdUnitPath(profile.name, ctx.env));
}

/** DI5, DI15: writes the launchd agent of `profile` as this program renders it. */
export function writeLaunchdPlist(ctx: ServiceContext, profile: LocalProfile): string {
  const plistPath = launchdPlistPath(profile.name, ctx.env);
  mkdirSync(launchAgentsDir(ctx.env), { recursive: true, mode: 0o755 });
  writeFileSync(plistPath, renderLaunchdPlist(profile, resolveStableLaunchdExecPath(ctx.execPath)), { mode: 0o644 });
  chmodSync(plistPath, 0o644);
  return plistPath;
}

/** DI5, DI15: installs and starts the user service for `profile`. Never requires sudo. */
export function startService(ctx: ServiceContext, profile: LocalProfile): ServiceStartResult {
  if (ctx.platform === "darwin") {
    const label = launchdLabel(profile.name);
    const launchExec = resolveStableLaunchdExecPath(ctx.execPath);
    const bundlePath = bundlePathFromExec(launchExec);
    if (bundlePath !== null) {
      registerBundleWithLaunchServices(bundlePath, ctx.runner);
    }
    const plistPath = writeLaunchdPlist(ctx, profile);
    const domain = `gui/${ctx.uid}`;
    // Unload any previous definition quietly before bootstrapping the fresh plist.
    unload(ctx, profile);
    ctx.runner(MACOS_LAUNCHCTL, ["enable", `${domain}/${label}`]);
    let boot = ctx.runner(MACOS_LAUNCHCTL, ["bootstrap", domain, plistPath]);
    if (
      boot.exitCode !== 0 &&
      /Input\/output error|already in progress/i.test(boot.stderr)
    ) {
      // macOS launchd bootout can unload asynchronously; retry once briefly on transient EIO/EINPROGRESS.
      const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(sleepBuf, 0, 0, 200);
      boot = ctx.runner(MACOS_LAUNCHCTL, ["bootstrap", domain, plistPath]);
    }
    if (boot.exitCode !== 0) {
      throw new CliError("server.failed", `launchctl bootstrap failed: ${boot.stderr.trim() || `exit ${boot.exitCode}`}`, { exitCode: EXIT_FAIL });
    }
    const kick = ctx.runner(MACOS_LAUNCHCTL, ["kickstart", `${domain}/${label}`]);
    if (kick.exitCode !== 0) {
      throw new CliError("server.failed", `launchctl kickstart failed: ${kick.stderr.trim() || `exit ${kick.exitCode}`}`, { exitCode: EXIT_FAIL });
    }
    return { unit: label, unitPath: plistPath };
  }

  if (ctx.platform === "linux") {
    const unit = systemdUnitName(profile.name);
    const unitPath = systemdUnitPath(profile.name, ctx.env);
    if (!systemdHere(ctx)) throw new CliError("system.unsupported", CLI_WORDS.noSystemd(profile.name), { exitCode: EXIT_FAIL });
    const before = existsSync(unitPath);
    mkdirSync(systemdUserDir(ctx.env), { recursive: true, mode: 0o755 });
    writeFileSync(unitPath, renderSystemdUnit(profile, ctx.execPath), { mode: 0o644 });
    chmodSync(unitPath, 0o644);
    const reload = ctx.runner("systemctl", ["--user", "daemon-reload"]);
    if (reload.exitCode !== 0) {
      // A unit nobody could load is not left as a service that is on.
      if (!before) rmSync(unitPath, { force: true });
      throw new CliError("server.failed", `systemctl daemon-reload failed: ${reload.stderr.trim() || `exit ${reload.exitCode}`}`, { exitCode: EXIT_FAIL });
    }
    const enable = ctx.runner("systemctl", ["--user", "enable", unit]);
    if (enable.exitCode !== 0) {
      throw new CliError("server.failed", `systemctl enable failed: ${enable.stderr.trim() || `exit ${enable.exitCode}`}`, { exitCode: EXIT_FAIL });
    }
    // As on macOS: what runs from here on is this program, with the unit as it is written now, also where one ran before.
    unload(ctx, profile);
    const start = ctx.runner("systemctl", ["--user", "start", unit]);
    if (start.exitCode !== 0) {
      throw new CliError("server.failed", `systemctl start failed: ${start.stderr.trim() || `exit ${start.exitCode}`}`, { exitCode: EXIT_FAIL });
    }
    // DI5: enable lingering so user service survives logout; if disallowed, warn clearly.
    let lingerWarning: string | undefined;
    const lingerArgs = ctx.user && !ctx.user.startsWith("-") ? ["enable-linger", "--", ctx.user] : ["enable-linger"];
    const linger = ctx.runner("loginctl", lingerArgs);
    if (linger.exitCode !== 0) {
      lingerWarning = "Could not enable lingering (loginctl enable-linger); the service will stop at logout.";
    }
    return { unit, unitPath, ...(lingerWarning !== undefined ? { lingerWarning } : {}) };
  }

  throw new CliError("system.unsupported", `service management is supported on macOS and Linux (not ${ctx.platform})`, { exitCode: EXIT_FAIL });
}

/**
 * DI5, DI15: returns true if an existing macOS launchd plist is missing `AssociatedBundleIdentifiers`
 * or gives Atom another time to stop than `stopSeconds` (as written, or as `loaded`), or points to a different executable than `resolveStableLaunchdExecPath(ctx.execPath)`.
 */
export function needsLegacyPlistRefresh(ctx: ServiceContext, profile: LocalProfile, loaded?: number): boolean {
  if (ctx.platform !== "darwin") return false;
  const plistPath = launchdPlistPath(profile.name, ctx.env);
  if (!existsSync(plistPath)) return false;
  try {
    const text = readFileSync(plistPath, "utf8");
    const expectedExec = xmlEscape(resolveStableLaunchdExecPath(ctx.execPath));
    return !text.includes("<key>AssociatedBundleIdentifiers</key>") || !text.includes(`<key>ExitTimeOut</key>\n  <integer>${stopSeconds(profile)}</integer>`) || (loaded !== undefined && loaded !== stopSeconds(profile)) || !text.includes(`<string>${expectedExec}</string>`);
  } catch {
    return false;
  }
}

/** DI5: stops the user service and removes its agent/unit so it does not start at login. */
export function stopService(ctx: ServiceContext, profile: LocalProfile): { unit: string; removedUnit: boolean } {
  if (ctx.platform === "darwin") {
    const label = launchdLabel(profile.name);
    const plistPath = launchdPlistPath(profile.name, ctx.env);
    unload(ctx, profile);
    const existed = existsSync(plistPath);
    if (existed) rmSync(plistPath, { force: true });
    return { unit: label, removedUnit: existed };
  }

  if (ctx.platform === "linux") {
    const unit = systemdUnitName(profile.name);
    const unitPath = systemdUnitPath(profile.name, ctx.env);
    unload(ctx, profile);
    ctx.runner("systemctl", ["--user", "disable", unit]);
    const existed = existsSync(unitPath);
    if (existed) {
      rmSync(unitPath, { force: true });
      ctx.runner("systemctl", ["--user", "daemon-reload"]);
    }
    return { unit, removedUnit: existed };
  }

  throw new CliError("system.unsupported", `service management is supported on macOS and Linux (not ${ctx.platform})`, { exitCode: EXIT_FAIL });
}

/** DI5: checks whether the user service is currently running and extracts its PID if available. */
export function queryServiceStatus(ctx: ServiceContext, profile: LocalProfile): ServiceStatus {
  if (ctx.platform === "darwin") {
    const label = launchdLabel(profile.name);
    const res = ctx.runner(MACOS_LAUNCHCTL, ["print", `gui/${ctx.uid}/${label}`]);
    if (res.exitCode !== 0) return { running: false };
    const pidMatch = /^\s*pid\s*=\s*(\d+)\s*$/im.exec(res.stdout);
    const running = /^\s*state\s*=\s*running\s*$/im.test(res.stdout) || pidMatch !== null;
    const pid = pidMatch !== null ? Number(pidMatch[1]) : undefined;
    const timeout = /^\s*exit timeout\s*=\s*(\d+)\s*$/im.exec(res.stdout);
    return running ? { running: true, ...(pid !== undefined && pid > 0 ? { pid } : {}), ...(timeout !== null ? { exitTimeout: Number(timeout[1]) } : {}) } : { running: false };
  }

  if (ctx.platform === "linux") {
    const unit = systemdUnitName(profile.name);
    const res = ctx.runner("systemctl", ["--user", "show", "-p", "ActiveState", "-p", "MainPID", unit]);
    // It answers for a unit it does not know too: another code is that it could not be asked (a shell with no user bus).
    if (res.exitCode !== 0) return { running: false, unknown: true };
    const pidMatch = /^MainPID=(\d+)$/m.exec(res.stdout);
    const pid = pidMatch !== null ? Number(pidMatch[1]) : undefined;
    // One that is ending has the store open still; one between two starts has no process.
    const active = /^ActiveState=active$/m.test(res.stdout) || (pid !== undefined && pid > 0 && /^ActiveState=(?:activating|deactivating|reloading)$/m.test(res.stdout));
    return active ? { running: true, ...(pid !== undefined && pid > 0 ? { pid } : {}) } : { running: false };
  }

  return { running: false };
}

/**
 * PT12: resolves a local profile's persistent `running/` directory for CLI crash-leftover recovery,
 * safely skipping `:memory:`, remote `files` (`s3://`/`https://`), or missing/non-directory/symlink paths.
 */
export function resolveProfileRunningDir(profile: LocalProfile): string | null {
  const settings = profile.settings as LocalProfileSettings & { cache?: unknown };
  const store = typeof settings.store === "string" ? settings.store.trim() : "";
  if (store === "" || store === ":memory:") return null;
  const cache = typeof settings.cache === "string" ? settings.cache.trim() : "";
  const files = typeof settings.files === "string" ? settings.files.trim() : "";
  const base = cache !== "" ? cache : files !== "" && !isObjectFilesUrl(files) ? files : "";
  if (base === "" || !isAbsolute(base)) return null;
  if (!isRealOwnedDir(base)) return null;
  const runningDir = join(base, "running");
  if (!isRealOwnedDir(runningDir)) return null;
  return runningDir;
}

/**
 * PT12: sweeps dead-owner crash records for a local profile strictly after confirming no Atom runs
 * for it (neither via its service manager nor over its Unix socket).
 */
export async function sweepStoppedProfileCrashLeftovers(
  ctx: ServiceContext,
  profile: LocalProfile,
  probeHealth: (profile: LocalProfile) => Promise<boolean> = probeProfileRunning,
): Promise<SweepCrashResult | null> {
  const runningDir = resolveProfileRunningDir(profile);
  if (runningDir === null) return null;
  const svc = queryServiceStatus(ctx, profile);
  if (svc.running || svc.unknown) return null;
  if (await probeHealth(profile)) return null;
  return await sweepCrashLeftovers(runningDir, { platform: ctx.platform });
}

const MAX_SELF_CGROUP_BYTES = 65_536;

/** Linux: bounded non-blocking read of `/proc/self/cgroup` (`null` off Linux or if unreadable). */
export function readSelfCgroup(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "linux" || process.platform !== "linux") return null;
  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync("/proc/self/cgroup", flags);
    const buf = Buffer.allocUnsafe(MAX_SELF_CGROUP_BYTES);
    let total = 0;
    while (total < MAX_SELF_CGROUP_BYTES) {
      const n = readSync(fd, buf, total, MAX_SELF_CGROUP_BYTES - total, null);
      if (n <= 0) break;
      total += n;
    }
    return buf.subarray(0, total).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * DI10 (#285): checks whether `/proc/self/cgroup` text places the calling process inside the given
 * systemd user unit (e.g. `avioos@default.service`), matching exact path segments so sibling names
 * like `avioos@default-2.service` never false-match while nested sub-cgroups below the unit do.
 */
export function isInSystemdUnitCgroup(cgroupText: string | null | undefined, unit: string): boolean {
  if (typeof cgroupText !== "string" || cgroupText === "" || unit === "" || unit.includes("/")) return false;
  for (const rawLine of cgroupText.split("\n")) {
    const c1 = rawLine.indexOf(":");
    if (c1 < 0) continue;
    const c2 = rawLine.indexOf(":", c1 + 1);
    if (c2 < 0) continue;
    let cgroupPath = rawLine.slice(c2 + 1).trim();
    if (cgroupPath.endsWith(" (deleted)")) {
      cgroupPath = cgroupPath.slice(0, -" (deleted)".length);
    }
    if (cgroupPath === "") continue;
    if (cgroupPath.split("/").includes(unit)) return true;
  }
  return false;
}

export interface CallerIdentityProbe {
  selfPid?: number;
  ancestors?: ReadonlySet<number>;
  /** Linux: raw contents of `/proc/self/cgroup` (`null` when unavailable). */
  cgroupText?: string | null;
}

/**
 * DI10 (#285): returns the name of the first profile in `targets` that the calling CLI process is
 * running inside — via process ancestry (`readSelfAncestors`, macOS + Linux) or Linux systemd
 * cgroup membership (`/proc/self/cgroup`, which still holds detached children no longer below Atom
 * in the process tree and works even without a systemd user bus) — or `null` if outside all targets.
 */
export function findSelfStoppingProfile(
  platform: NodeJS.Platform,
  targets: readonly { profile: LocalProfile; status: ServiceStatus }[],
  probe?: CallerIdentityProbe,
): string | null {
  if (targets.length === 0) return null;
  const selfPid = probe?.selfPid ?? process.pid;
  let ancestors: ReadonlySet<number> | undefined;
  let cgroupText: string | null | undefined;

  const getAncestors = (): ReadonlySet<number> => {
    if (ancestors === undefined) {
      ancestors = probe?.ancestors ?? readSelfAncestors(platform, selfPid);
    }
    return ancestors;
  };
  const getCgroup = (): string | null => {
    if (cgroupText === undefined) {
      cgroupText = probe?.cgroupText !== undefined ? probe.cgroupText : readSelfCgroup(platform);
    }
    return cgroupText;
  };

  for (const { profile, status } of targets) {
    if (status.pid !== undefined && isValidPid(status.pid)) {
      if (status.pid === selfPid || getAncestors().has(status.pid)) {
        return profile.name;
      }
    }
    if (platform === "linux" && isInSystemdUnitCgroup(getCgroup(), systemdUnitName(profile.name))) {
      return profile.name;
    }
  }
  return null;
}

/** DI5: opens a URL in the system browser (strictly origin only — never setup code or token in URL!). */
export function openInBrowser(ctx: Pick<ServiceContext, "platform" | "runner">, origin: string): void {
  const url = new URL(origin);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError("input.invalid", "can only open http or https origins", { exitCode: EXIT_USAGE });
  }
  // DI5: never carry path, query, or hash (so setup codes or tokens can never end up in process argv).
  const safeOrigin = `${url.origin}/`;
  const cmd = ctx.platform === "darwin" ? MACOS_OPEN : "xdg-open";
  if (ctx.platform === "linux" && ctx.runner === defaultCommandRunner) {
    // On Linux, xdg-open often spawns a browser inheriting stdio pipes; detach so `avioos open` returns immediately.
    try {
      const child = spawn([cmd, safeOrigin], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      child.unref();
      return;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new CliError("server.failed", `could not open browser via ${cmd}: ${msg}`, { exitCode: EXIT_FAIL });
    }
  }
  const res = ctx.runner(cmd, [safeOrigin]);
  if (res.exitCode !== 0) {
    throw new CliError("server.failed", `could not open browser via ${cmd}: ${res.stderr.trim() || `exit ${res.exitCode}`}`, { exitCode: EXIT_FAIL });
  }
}

/**
 * OW5: whether a desktop browser is reachable from this terminal.
 * False over SSH (`$SSH_CONNECTION`) or on Linux without `$DISPLAY` or `$WAYLAND_DISPLAY`.
 */
export function isDesktopEnvironment(env: EnvMap, platform: NodeJS.Platform): boolean {
  if (typeof env.SSH_CONNECTION === "string" && env.SSH_CONNECTION.trim() !== "") return false;
  if (platform === "linux") {
    const hasDisplay = typeof env.DISPLAY === "string" && env.DISPLAY.trim() !== "";
    const hasWayland = typeof env.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.trim() !== "";
    return hasDisplay || hasWayland;
  }
  return platform === "darwin";
}

const LINK_TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const APPROVAL_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

/**
 * OW5, OW6: constructs `<origin>/(welcome|approve)#<tokenOrId>` from the profile's own origin
 * and a strictly validated 16..64 character `[A-Za-z0-9_-]` token or id (`response.invalid`, exit 1 otherwise).
 */
export function buildSecretLink(origin: string, route: "welcome" | "approve", tokenOrId: unknown): string {
  if (typeof tokenOrId !== "string" || !LINK_TOKEN_RE.test(tokenOrId)) {
    throw new CliError("response.invalid", "server returned an invalid link token", { exitCode: EXIT_FAIL });
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new CliError("input.invalid", "invalid profile origin", { exitCode: EXIT_USAGE });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError("input.invalid", "can only open http or https origins", { exitCode: EXIT_USAGE });
  }
  return `${url.origin}/${route}#${tokenOrId}`;
}

/** OW6, OW13: validates a server-provided confirmation code (`XXXX-XXXX`) before printing it. */
export function validateApprovalCode(code: unknown): string {
  if (typeof code !== "string" || !APPROVAL_CODE_RE.test(code)) {
    throw new CliError("response.invalid", "server returned an invalid confirmation code", { exitCode: EXIT_FAIL });
  }
  return code;
}

/** OW6, OW13: validates a server-provided program key against A31's form before printing or storing it. */
export function validateProgramKey(token: unknown): string {
  if (typeof token !== "string" || !programTokenShape(token)) {
    throw new CliError("response.invalid", "server returned an invalid key", { exitCode: EXIT_FAIL });
  }
  return token;
}

/**
 * OW5, OW6: hands a welcome or approval link to the default browser WITHOUT passing the link
 * in any process's arguments.
 * - macOS: `/usr/bin/osascript` reading `open location "<link>"` on stdin.
 * - Linux: never invokes a browser with a secret link (returns `{ opened: false }`); caller prints it on TTY.
 */
export function openSecretLink(
  ctx: Pick<ServiceContext, "platform" | "runner">,
  link: string,
): { opened: boolean } {
  if (/["\\\r\n\u0000-\u001F\u007F]/.test(link)) {
    throw new CliError("response.invalid", "refusing unsafe browser link", { exitCode: EXIT_FAIL });
  }
  if (ctx.platform !== "darwin") return { opened: false };
  const script = `open location "${link}"\n`;
  const res = ctx.runner(MACOS_OSASCRIPT, [], script);
  return { opened: res.exitCode === 0 };
}

/** OW5, OW7: reads the account's full name (`id -F` on macOS, GECOS name on Linux), or null. */
export function accountFullName(
  ctx: Pick<ServiceContext, "platform" | "runner" | "uid">,
): string | null {
  let raw = "";
  if (ctx.platform === "darwin") {
    const res = ctx.runner("id", ["-F"]);
    if (res.exitCode === 0) raw = res.stdout.trim();
  } else if (ctx.platform === "linux") {
    const uidStr = String(ctx.uid);
    try {
      const passwd = readFileSync("/etc/passwd", "utf8");
      for (const line of passwd.split("\n")) {
        const parts = line.split(":");
        if (parts[2] === uidStr && parts[4]) {
          raw = parts[4].split(",")[0]!.trim();
          break;
        }
      }
    } catch {
      raw = "";
    }
    if (raw === "") {
      const res = ctx.runner("getent", ["passwd", uidStr]);
      if (res.exitCode === 0) {
        const parts = res.stdout.trim().split(":");
        if (parts[4]) raw = parts[4].split(",")[0]!.trim();
      }
    }
  }
  if (raw === "" || [...raw].length > 64 || hasControlOrBidi(raw)) return null;
  return raw;
}

/** Ensures parent directory exists for tests inspecting unit paths. */
export function serviceUnitDirectory(ctx: Pick<ServiceContext, "env" | "platform">): string {
  return ctx.platform === "darwin" ? launchAgentsDir(ctx.env) : dirname(systemdUnitPath("default", ctx.env));
}

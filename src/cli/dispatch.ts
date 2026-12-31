// DI1, DI3, DI4, DI5, DI8: command parser and dispatcher for `avioos`.
// Pure async `dispatch(argv, ctx)` returns `{ exitCode, stdout, stderr }` so every command,
// exit code (0/1/2/3), `--json` shape, and failure output is directly testable in unit tests.

import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import type { Atom, Found, Page } from "../../contract/model";
import { probeProcessTracking, type ProcessTrackingStatus } from "../process/status";
import { MACOS_OSASCRIPT, resolveMacBundle } from "./bundle";
import type { KeychainStore } from "../server/keychain";
import { readDailyLogs } from "../server/logs";
import { runAgentConnect } from "./agent";
import { clientFor, probeProfileHealth, probeProfileRunning, seg, throwApiError, type ProfileClient } from "./client";
import { asCliError, CliError, EXIT_FAIL, EXIT_OK, EXIT_STOPPED, EXIT_USAGE } from "./errors";
import type { TrustRoots } from "./keys";
import { createUserToken, listUserTokens, loginProfile, revokeUserToken } from "./login";
import { DEFAULT_PROFILE, channelFilePath, dataDir, profilesDir, type EnvMap } from "./paths";
import {
  addRemoteProfile,
  createLocalProfile,
  ensurePrivateDir,
  listProfiles,
  loadProfile,
  readOwnerOnlyFile,
  readProfileToken,
  removeDirNoFollow,
  removeLocalProfileKey,
  removeLocalProfileSocket,
  resolveProfile,
  writePrivateFile,
  type LocalProfile,
  type Profile,
  type ProfileEnv,
} from "./profiles";
import { readVaultSecretValue, systemPromptIO, type PromptIO } from "./prompt";
import { validateChannelSwitch, type ReleaseTarget } from "./release";
import {
  defaultCommandRunner,
  findSelfStoppingProfile,
  isDesktopEnvironment,
  queryServiceStatus,
  startService,
  stopService,
  sweepStoppedProfileCrashLeftovers,
  unsure,
  type CallerIdentityProbe,
  type CommandRunner,
  type ServiceContext,
} from "./service";
import {
  finishStartOutput,
  openProfileForFinder,
  runApprovalFlow,
  runOpenCommand,
  runRecoverCommand,
  runSetupCommand,
  type OwnerContext,
} from "./owner";
import { performUninstall } from "./uninstall";
import { exportStore, importStore } from "./export";
import { FORMAT } from "../kernel/store";
import { probeVecScanBackend } from "../kernel/vec-scan";
import { offSaid, performRollback, performUpdate, precheckRollback, probePreviousFormat, rollbackStores, type RollbackStore } from "./update";
import { updateSayer } from "./update-says";
import { readFeedUrl, readUpdatesEnabled, writeFeedUrl, writeUpdatesEnabled } from "./updates";
import { versionInfo, type ReleaseChannel, type VersionInfo } from "./version";
import { CLI_WORDS } from "./words";

export interface DispatchContext {
  env?: EnvMap;
  platform?: NodeJS.Platform;
  arch?: string;
  target?: ReleaseTarget;
  osVersion?: string;
  kernel?: string;
  plistPath?: string;
  execPath?: string;
  uid?: number;
  user?: string;
  version?: VersionInfo;
  io?: PromptIO;
  keychain?: KeychainStore;
  runner?: CommandRunner;
  isPortFree?: (port: number) => Promise<boolean>;
  /** Injected handler for `avioos serve` in tests; defaults to running the real server. */
  serve?: (env: EnvMap) => Promise<number>;
  /** Injected handler for `avioos runner` in tests; defaults to running the isolated flow runner. */
  runnerServe?: (env: EnvMap) => Promise<number>;
  /** Injected handler for `avioos mcp` in tests; defaults to running the real stdio bridge. */
  mcp?: (profile: Profile, platform: NodeJS.Platform, agent?: string) => Promise<number>;
  /** Optional overrides for update/rollback/uninstall tests (DI9, DI10, DI13). */
  roots?: TrustRoots;
  ca?: string;
  now?: () => Date;
  fetchBytes?: (url: string, maxBytes: number) => Promise<Uint8Array>;
  isHomebrew?: boolean;
  isManaged?: boolean;
  probeVersion?: (binPath: string) => string;
  previousMaxFormat?: number;
  /** Optional overrides for OW5–OW15 & DI15 CLI tests. */
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
  pollIntervalMs?: number;
  onNotice?: (line: string) => void;
  /** PT16: optional override for local process tracking probe in `avioos status` tests. */
  probeTracking?: (opts: { platform: NodeJS.Platform; running: boolean; servicePid?: number }) => ProcessTrackingStatus | null;
  /** Optional override for native vector-scan probe in `avioos status` tests. */
  probeVectorScan?: () => "native" | "TypeScript";
  /** Optional stderr writer for streaming approval notices (defaults to `process.stderr.write`). */
  writeStderr?: (chunk: string) => void;
  hostname?: string;
  appleTeamId?: string;
  /** Optional streaming stdout writer (used by `main.ts` so `avioos export` streams in O(1) memory with backpressure). */
  writeStdout?: (chunk: string) => void | Promise<void>;
  /** Optional raw stdin bytes for `avioos import` tests. */
  stdinBytes?: Uint8Array;
  /** Optional caller ancestry/cgroup probe override for DI10 (#285) tests. */
  caller?: CallerIdentityProbe;
}

export interface DispatchResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean>;
  json: boolean;
  profile?: string;
}

const BOOLEAN_FLAGS = new Set(["json", "help", "h", "version", "V", "remove-data", "yes", "store", "password", "password-stdin", "approve"]);
const VALUE_FLAGS = new Set([
  "profile",
  "token-file",
  "ca-file",
  "permissions",
  "days",
  "name",
  "lines",
  "in",
  "out",
  "store-file",
  "archives",
  "limit",
  "description",
  "atoms",
  "places",
  "user",
  "agent",
  "host",
]);

/** Detects the primary subcommand before full flag parsing so `--store` can be value-taking for `export`/`import` and boolean for `rollback`. */
function detectCommand(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") return argv[i + 1];
    if (arg === "-h" || arg === "-V") continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (eq === -1 && VALUE_FLAGS.has(key)) {
        i++;
      } else if (eq === -1 && key === "store") {
        // `--store <path> export|import` precedes the subcommand; `--store rollback` keeps `--store` boolean.
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-") && next !== "rollback" && next !== "export" && next !== "import") {
          i++;
        }
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) continue;
    return arg;
  }
  return undefined;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  let endOfFlags = false;
  const cmdHint = detectCommand(argv);
  const storeTakesValue = cmdHint === "export" || cmdHint === "import";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (endOfFlags) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    if (arg === "-V") {
      flags.set("version", true);
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);
      if (key === "store" ? !storeTakesValue : BOOLEAN_FLAGS.has(key)) {
        if (inline !== undefined) throw new CliError("input.invalid", `--${key} takes no value`, { exitCode: EXIT_USAGE });
        flags.set(key, true);
        continue;
      }
      if ((key === "store" && storeTakesValue) || VALUE_FLAGS.has(key)) {
        const val = inline ?? argv[++i];
        if (val === undefined) throw new CliError("input.invalid", `--${key} requires a value`, { exitCode: EXIT_USAGE });
        flags.set(key, val);
        continue;
      }
      throw new CliError("input.invalid", `unknown option --${key}`, { exitCode: EXIT_USAGE });
    }
    if (arg.startsWith("-") && arg.length > 1) {
      throw new CliError("input.invalid", `unknown option ${arg}`, { exitCode: EXIT_USAGE });
    }
    positional.push(arg);
  }

  const profileVal = flags.get("profile");
  return {
    positional,
    flags,
    json: flags.get("json") === true,
    profile: typeof profileVal === "string" ? profileVal : undefined,
  };
}

function stringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function wholeFlag(flags: Map<string, string | boolean>, name: string, min: number, max: number): number | undefined {
  const v = stringFlag(flags, name);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) throw new CliError("input.invalid", `--${name} must be a whole number`, { exitCode: EXIT_USAGE });
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new CliError("input.invalid", `--${name} must be between ${min} and ${max}`, { exitCode: EXIT_USAGE });
  }
  return n;
}

const HELP_TEXT = `Usage: avioos [--profile <name>] [--json] <command>

Commands:
  serve                        Run Atom as a server (reads AVIOOS_* settings, or --profile <name>)
  runner                       Run an isolated flow runner service (reads AVIOOS_RUNNER_* settings)
  mcp [--agent <name>]         Bridge stdio JSON-RPC to the profile's MCP server (/mcp)
  agent create <name>          Create an agent and save its key (browser approval)
  agent connect <name>         Print MCP host settings for a saved agent (--host generic|claude-desktop|claude-code)
  profile create <name>        Create a local profile
  profile add <name> <origin>  Add a remote profile (--token-file <file|-> [--ca-file <path>])
  profile remove <name>        Stop & remove profile service (--remove-data to delete data & key)
  profiles                     List local and remote profiles
  start                        Install and start the local profile's service
  stop                         Stop and remove the local profile's service
  status                       Show whether the profile is running (exit 3 if stopped)
  logs                         Show recent lines from the profile's daily logs
  open                         Open avioos in your browser (or finish setting it up)
  setup                        Set up avioos at the terminal (for servers and scripts)
  recover [--user <name>]      Get back into avioos from this machine
  setup-code                   Print the active setup code for the local profile
  login [--password]           Sign the command line in (browser approval, or --password)
  key list|create|revoke       Manage keys for programs (alias: token; list takes --approve or --password)
  ls [path]                    List roots or children of an atom
  get <id or path>             Read an atom
  search <q>                   Search atoms by name and text
  vault set <name>             Write a vault secret (no echo at TTY, or stdin <= 32 KiB)
  export [options]             Export a store snapshot as streaming NDJSON (--store, --store-file, --out, --archives)
  import [options]             Import a store snapshot into an empty store (--store, --store-file, --in, --archives)
  channel [stable|beta]        Show or switch the release channel (never to/from dev)
  updates [on|off]             Show or toggle daily update checks for this installation
  feed [<url>|default]         Show or set the HTTPS release feed URL
  update                       Download, verify, and apply the latest release
  rollback [--store]           Roll back to the previous version (--store also puts back the copy of data that version cannot open)
  uninstall [--remove-data]    Remove services and program (--remove-data removes folders and keys)
  --version                    Show version, channel, and commit
`;

const KEY_HELP_TEXT = `Usage: avioos key <list|create|revoke> [options]   (alias: token)

Subcommands:
  key list [--approve | --password]
      Show where to view keys in Settings › Advanced, or list keys with --approve or --password.
  key create --name <program> [--permissions p1,p2] [--days N] [--places id1,id2] [--password]
      Create a key for a program (prints the notice to stderr and only the key to stdout).
  key revoke <id> [--password]
      Remove an existing key by id.
`;

const AGENT_HELP_TEXT = `Usage: avioos agent <create|connect> [options]

Subcommands:
  agent create <name> [--description text] [--permissions p1,p2] [--days N] [--places id1,id2]
      Create an agent via browser approval and save its key (mode 0600).
  agent connect <name> [--host generic|claude-desktop|claude-code]
      Print MCP host configuration for a saved agent without exposing its key.
`;

/** #203: detects `--help` or `-h` anywhere before `--` so it is never swallowed as a flag value or triggers an approval. */
function wantsHelpBeforeEnd(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

/** Returns focused subcommand help where available, else the top-level CLI help. */
function helpTextFor(argv: readonly string[]): string {
  const cmd = detectCommand(argv);
  if (cmd === "key" || cmd === "token") return KEY_HELP_TEXT;
  if (cmd === "agent") return AGENT_HELP_TEXT;
  return HELP_TEXT;
}

function ok(stdout: string, exitCode = EXIT_OK): DispatchResult {
  return { exitCode, stdout, stderr: "" };
}

function jsonOut(value: unknown, exitCode = EXIT_OK): DispatchResult {
  return { exitCode, stdout: `${JSON.stringify(value)}\n`, stderr: "" };
}

function failOut(error: CliError, json: boolean): DispatchResult {
  if (json) {
    const payload: Record<string, unknown> = {
      error: error.code,
      ...(error.detail ? { message: error.detail } : {}),
      ...(error.extra ?? {}),
    };
    return { exitCode: error.exitCode, stdout: "", stderr: `${JSON.stringify(payload)}\n` };
  }
  const msg = error.detail ? `${error.code}: ${error.detail}` : error.code;
  return { exitCode: error.exitCode, stdout: "", stderr: `avioos: ${msg}\n` };
}

function requireLocal(profile: Profile, command: string): LocalProfile {
  if (profile.kind !== "local") {
    throw new CliError("input.invalid", `${command} is only for local profiles (${profile.name} is remote)`, { exitCode: EXIT_USAGE });
  }
  return profile;
}

/** Walks a `/`-separated path from `/api/v1/roots` down to the target atom, safely encoding every segment. */
async function walkPath(client: ProfileClient, rawPath: string): Promise<Atom> {
  const segments = rawPath.split("/").filter(s => s !== "");
  if (segments.length === 0) {
    throw new CliError("input.invalid", "path is empty", { exitCode: EXIT_USAGE });
  }
  let current: Atom | null = null;
  for (let i = 0; i < segments.length; i++) {
    const wanted = segments[i]!;
    let after: string | null = null;
    let found: Atom | null = null;
    let isPlaceList = false;
    const placeMatches: Atom[] = [];
    for (;;) {
      const basePath: string = i === 0 ? "/api/v1/roots" : `/api/v1/atoms/${seg(current!.id)}/children`;
      const query: string = after === null ? `${basePath}?limit=100` : `${basePath}?limit=100&after=${seg(after)}`;
      const page: Page = await client.json<Page>({ path: query });
      if (i === 0 && (isPlaceList || page.atoms.some(a => (a as Atom & { place?: boolean }).place === true))) {
        isPlaceList = true;
        for (const a of page.atoms) {
          if (a.name === wanted) placeMatches.push(a);
        }
        if (page.next === null) break;
        after = page.next;
        continue;
      }
      const match = page.atoms.find(a => a.name === wanted);
      if (match !== undefined) {
        found = match;
        break;
      }
      if (page.next === null) break;
      after = page.next;
    }
    if (isPlaceList) {
      if (placeMatches.length > 1) {
        throw new CliError("input.invalid", "ambiguous root path; address by id", { exitCode: EXIT_USAGE });
      }
      found = placeMatches[0] ?? null;
    }
    if (found === null) throw new CliError("atom.not_found", rawPath, { exitCode: EXIT_FAIL });
    current = found;
  }
  // Fetch full atom record for the final target.
  return await client.json<Atom>({ path: `/api/v1/atoms/${seg(current!.id)}` });
}

/** Resolves `<id or path>` safely (never putting user text into the URL authority!). */
async function resolveAtomArg(client: ProfileClient, arg: string): Promise<Atom> {
  if (arg.includes("/")) return await walkPath(client, arg);
  const direct = await client.request<Atom>({ path: `/api/v1/atoms/${seg(arg)}` });
  if (direct.ok) return direct.body;
  if (direct.status === 404) {
    // Fall back to matching a root atom by name.
    try {
      return await walkPath(client, arg);
    } catch (error) {
      if (error instanceof CliError && error.code === "input.invalid") throw error;
      // Throw original 404 below.
    }
  }
  // Surface the original API error code without a duplicate round-trip.
  throwApiError(direct);
}

const FINDER_PSN_RE = /^-psn_\d+_\d+$/;

function escapeAppleScriptLiteral(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

// DI15: 100% static constant AppleScript literals (zero runtime interpolation; icon path passed via
// explicit child environment variable `AVIOOS_ICON_PATH` when present).
const FINDER_STOPPED_SCRIPT_WITH_ICON =
  `activate\ndisplay dialog "${escapeAppleScriptLiteral(CLI_WORDS.finderStoppedBody)}" ` +
  `with title "${escapeAppleScriptLiteral(CLI_WORDS.finderDialogTitle)}" ` +
  `with icon POSIX file (system attribute "AVIOOS_ICON_PATH") ` +
  `buttons {"${escapeAppleScriptLiteral(CLI_WORDS.finderButtonCancel)}", "${escapeAppleScriptLiteral(CLI_WORDS.finderButtonStart)}"} ` +
  `default button "${escapeAppleScriptLiteral(CLI_WORDS.finderButtonStart)}" ` +
  `cancel button "${escapeAppleScriptLiteral(CLI_WORDS.finderButtonCancel)}" giving up after 60\n`;

const FINDER_STOPPED_SCRIPT_NO_ICON =
  `activate\ndisplay dialog "${escapeAppleScriptLiteral(CLI_WORDS.finderStoppedBody)}" ` +
  `with title "${escapeAppleScriptLiteral(CLI_WORDS.finderDialogTitle)}" ` +
  `buttons {"${escapeAppleScriptLiteral(CLI_WORDS.finderButtonCancel)}", "${escapeAppleScriptLiteral(CLI_WORDS.finderButtonStart)}"} ` +
  `default button "${escapeAppleScriptLiteral(CLI_WORDS.finderButtonStart)}" ` +
  `cancel button "${escapeAppleScriptLiteral(CLI_WORDS.finderButtonCancel)}" giving up after 60\n`;

const FINDER_START_FAILED_SCRIPT_WITH_ICON =
  `activate\ndisplay dialog "${escapeAppleScriptLiteral(CLI_WORDS.finderStartFailedBody)}" ` +
  `with title "${escapeAppleScriptLiteral(CLI_WORDS.finderDialogTitle)}" ` +
  `with icon POSIX file (system attribute "AVIOOS_ICON_PATH") ` +
  `buttons {"OK"} default button "OK" giving up after 60\n`;

const FINDER_START_FAILED_SCRIPT_NO_ICON =
  `activate\ndisplay dialog "${escapeAppleScriptLiteral(CLI_WORDS.finderStartFailedBody)}" ` +
  `with title "${escapeAppleScriptLiteral(CLI_WORDS.finderDialogTitle)}" ` +
  `buttons {"OK"} default button "OK" giving up after 60\n`;

const FINDER_OPEN_FAILED_SCRIPT_WITH_ICON =
  `activate\ndisplay dialog "${escapeAppleScriptLiteral(CLI_WORDS.finderOpenFailedBody)}" ` +
  `with title "${escapeAppleScriptLiteral(CLI_WORDS.finderDialogTitle)}" ` +
  `with icon POSIX file (system attribute "AVIOOS_ICON_PATH") ` +
  `buttons {"OK"} default button "OK" giving up after 60\n`;

const FINDER_OPEN_FAILED_SCRIPT_NO_ICON =
  `activate\ndisplay dialog "${escapeAppleScriptLiteral(CLI_WORDS.finderOpenFailedBody)}" ` +
  `with title "${escapeAppleScriptLiteral(CLI_WORDS.finderDialogTitle)}" ` +
  `buttons {"OK"} default button "OK" giving up after 60\n`;

function bundleIconIfPresent(execPath: string): string | null {
  const layout = resolveMacBundle(execPath);
  if (layout === null) return null;
  try {
    const st = lstatSync(layout.iconPath);
    return st.isFile() && !st.isSymbolicLink() ? layout.iconPath : null;
  } catch {
    return null;
  }
}

/**
 * DI15: strictly gated LaunchServices (Finder/Spotlight) detection.
 * True ONLY on macOS when `XPC_SERVICE_NAME` starts with `application.com.avioos.avioos.`,
 * neither stdin nor stdout is a TTY, a desktop session is active, and `argv` is empty or a
 * single legacy `-psn_<digits>_<digits>` argument.
 */
function isFinderLaunch(
  argv: readonly string[],
  env: EnvMap,
  platform: NodeJS.Platform,
  stdinIsTTY: boolean,
  stdoutIsTTY: boolean,
): boolean {
  if (platform !== "darwin") return false;
  if (stdinIsTTY || stdoutIsTTY) return false;
  if (!isDesktopEnvironment(env, platform)) return false;
  if (typeof env.XPC_SERVICE_NAME !== "string" || !env.XPC_SERVICE_NAME.startsWith("application.com.avioos.avioos.")) {
    return false;
  }
  return argv.length === 0 || (argv.length === 1 && FINDER_PSN_RE.test(argv[0]!));
}

async function runFinderLaunch(
  profileEnv: ProfileEnv,
  serviceCtx: ServiceContext,
  ownerCtx: OwnerContext,
): Promise<DispatchResult> {
  // DI15: ignore `AVIOOS_PROFILE` completely and never auto-create `default` while stopped.
  const cleanEnv: EnvMap = { ...profileEnv.env, AVIOOS_PROFILE: undefined };
  const finderProfileEnv: ProfileEnv = { ...profileEnv, env: cleanEnv };
  const iconPath = bundleIconIfPresent(serviceCtx.execPath);
  const dialogEnv = iconPath !== null ? { AVIOOS_ICON_PATH: iconPath } : undefined;

  let existingDefault: LocalProfile | null = null;
  try {
    const loaded = loadProfile(finderProfileEnv, DEFAULT_PROFILE);
    if (loaded.kind === "local") existingDefault = loaded;
  } catch {
    existingDefault = null;
  }

  if (existingDefault !== null) {
    const svc = queryServiceStatus(serviceCtx, existingDefault);
    const healthy = svc.running || (await probeProfileHealth(existingDefault));
    if (healthy) {
      try {
        await openProfileForFinder(existingDefault, ownerCtx);
        return ok("");
      } catch {
        serviceCtx.runner(
          MACOS_OSASCRIPT,
          [],
          iconPath !== null ? FINDER_OPEN_FAILED_SCRIPT_WITH_ICON : FINDER_OPEN_FAILED_SCRIPT_NO_ICON,
          dialogEnv,
        );
        return { exitCode: EXIT_FAIL, stdout: "", stderr: "" };
      }
    }
  }

  // `default` is absent or stopped: ask explicit consent before creating or starting anything.
  const dialog = serviceCtx.runner(
    MACOS_OSASCRIPT,
    [],
    iconPath !== null ? FINDER_STOPPED_SCRIPT_WITH_ICON : FINDER_STOPPED_SCRIPT_NO_ICON,
    dialogEnv,
  );
  const confirmed =
    dialog.exitCode === 0 &&
    dialog.stdout.includes(`button returned:${CLI_WORDS.finderButtonStart}`) &&
    !dialog.stdout.includes("gave up:true");
  if (!confirmed) {
    return ok("");
  }

  let profile: LocalProfile;
  try {
    profile = requireLocal(
      await resolveProfile(finderProfileEnv, DEFAULT_PROFILE, { createDefault: true }),
      "start",
    );
    startService(serviceCtx, profile);
  } catch {
    serviceCtx.runner(
      MACOS_OSASCRIPT,
      [],
      iconPath !== null ? FINDER_START_FAILED_SCRIPT_WITH_ICON : FINDER_START_FAILED_SCRIPT_NO_ICON,
      dialogEnv,
    );
    return { exitCode: EXIT_FAIL, stdout: "", stderr: "" };
  }

  try {
    const waitMs = ownerCtx.serviceCtx.runner === defaultCommandRunner ? 3_000 : 0;
    await openProfileForFinder(profile, ownerCtx, { waitMs });
    return ok("");
  } catch {
    serviceCtx.runner(
      MACOS_OSASCRIPT,
      [],
      iconPath !== null ? FINDER_OPEN_FAILED_SCRIPT_WITH_ICON : FINDER_OPEN_FAILED_SCRIPT_NO_ICON,
      dialogEnv,
    );
    return { exitCode: EXIT_FAIL, stdout: "", stderr: "" };
  }
}

/** Main testable CLI entry point (DI1, DI3, DI4, DI5, DI8, DI15). */
export async function dispatch(argv: readonly string[], ctx: DispatchContext = {}): Promise<DispatchResult> {
  const env: EnvMap = ctx.env ?? process.env;
  const platform: NodeJS.Platform = ctx.platform ?? process.platform;
  const ver: VersionInfo = ctx.version ?? versionInfo();
  const channel: ReleaseChannel = ver.channel;
  const io: PromptIO = ctx.io ?? systemPromptIO();
  const runner: CommandRunner = ctx.runner ?? defaultCommandRunner;
  const uid = ctx.uid ?? (process.getuid ? process.getuid() : 0);
  const user = ctx.user ?? (() => {
    try {
      return userInfo().username;
    } catch {
      return env.USER ?? "user";
    }
  })();
  const execPath = ctx.execPath ?? process.execPath;
  const stdinIsTTY = ctx.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const stdoutIsTTY = ctx.stdoutIsTTY ?? Boolean(process.stdout.isTTY);

  const profileEnv: ProfileEnv = { env, platform, channel, keychain: ctx.keychain, isPortFree: ctx.isPortFree };
  const serviceCtx: ServiceContext = { env, platform, execPath, uid, user, runner, notice: text => (ctx.writeStderr ?? (said => process.stderr.write(said)))(`${text}\n`) };
  const ownerCtx: OwnerContext = {
    env,
    platform,
    serviceCtx,
    io,
    stdoutIsTTY,
    stderrIsTTY: ctx.stderrIsTTY ?? Boolean(process.stderr.isTTY),
    pollIntervalMs: ctx.pollIntervalMs,
    onNotice: ctx.onNotice,
    writeStderr: ctx.writeStderr,
    hostname: ctx.hostname,
  };

  // DI15: handle macOS Finder/Spotlight LaunchServices launch before CLI argument parsing.
  if (isFinderLaunch(argv, env, platform, stdinIsTTY, stdoutIsTTY)) {
    return await runFinderLaunch(profileEnv, serviceCtx, ownerCtx);
  }

  // Internal store-format probe used by `avioos rollback` to query `avioos.previous`.
  if (argv.length === 1 && argv[0] === "--store-format") {
    return ok(`${FORMAT}\n`);
  }

  // #203: `--help` / `-h` on any command or subcommand always prints help and exits 0 without contacting any server or opening an approval.
  const endIdx = argv.indexOf("--");
  const argsBeforeEnd = endIdx === -1 ? argv : argv.slice(0, endIdx);
  if (wantsHelpBeforeEnd(argv)) {
    if (argsBeforeEnd.includes("--json")) {
      return failOut(new CliError("input.invalid", "command required", { exitCode: EXIT_USAGE }), true);
    }
    return ok(helpTextFor(argv));
  }

  // Detect `--json` early even if argument parsing fails, so failures respect `--json` on stderr.
  const wantsJsonEarly = argv.includes("--json");
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    return failOut(asCliError(error), wantsJsonEarly);
  }

  const { positional, flags, json } = parsed;

  try {
    if (flags.get("version") === true) {
      if (positional.length > 0) {
        throw new CliError("input.invalid", `unexpected argument ${JSON.stringify(positional[0])}`, { exitCode: EXIT_USAGE });
      }
      if (json) return jsonOut(ver);
      return ok(`avioos ${ver.version} (${ver.channel}, ${ver.commit})\n`);
    }
    if (flags.get("help") === true || positional.length === 0) {
      if (json) throw new CliError("input.invalid", "command required", { exitCode: EXIT_USAGE });
      return ok(HELP_TEXT);
    }

    const cmd = positional[0]!;
    const rest = positional.slice(1);

    // `avioos serve` — refuses `--json` (DI1); explicit `--profile <name>` runs that local profile's settings.json.
    if (cmd === "serve") {
      if (json) throw new CliError("input.invalid", "serve does not support --json", { exitCode: EXIT_USAGE });
      if (rest.length > 0) throw new CliError("input.invalid", `unexpected argument ${JSON.stringify(rest[0])}`, { exitCode: EXIT_USAGE });
      let serveEnv: EnvMap = env;
      if (parsed.profile !== undefined) {
        if (env.AVIOOS_SETTINGS !== undefined && env.AVIOOS_SETTINGS !== "") {
          throw new CliError("input.invalid", "--profile cannot be combined with AVIOOS_SETTINGS", { exitCode: EXIT_USAGE });
        }
        const profile = requireLocal(loadProfile(profileEnv, parsed.profile), "serve");
        serveEnv = { ...env, AVIOOS_SETTINGS: profile.settingsPath };
        // A37, DI2, CL16: `readSettings(serveEnv)` deletes `AVIOOS_KEY`, `ATOM_KEY`, and PostgreSQL `AVIOOS_STORE`
        // from the object it receives; when cloning `process.env`, scrub them from `process.env` too so child processes never inherit them.
        if (env === process.env) {
          delete process.env.AVIOOS_KEY;
          delete process.env.ATOM_KEY;
          delete process.env.AVIOOS_S3_ACCESS_KEY_ID;
          delete process.env.AVIOOS_S3_SECRET_ACCESS_KEY;
          delete process.env.AVIOOS_RUNNER_SECRET;
          if (typeof process.env.AVIOOS_STORE === "string" && /^postgres(?:ql)?:\/\//i.test(process.env.AVIOOS_STORE.trim())) {
            delete process.env.AVIOOS_STORE;
          }
        }
      }
      const run = ctx.serve ?? (async e => (await import("./serve")).runServe(e));
      const exitCode = await run(serveEnv);
      return { exitCode, stdout: "", stderr: "" };
    }

    // `avioos runner` — CL11: isolated flow runner service, refuses `--json` and `--profile`.
    if (cmd === "runner") {
      if (json) throw new CliError("input.invalid", "runner does not support --json", { exitCode: EXIT_USAGE });
      if (parsed.profile !== undefined) throw new CliError("input.invalid", "runner does not accept --profile", { exitCode: EXIT_USAGE });
      if (rest.length > 0) throw new CliError("input.invalid", `unexpected argument ${JSON.stringify(rest[0])}`, { exitCode: EXIT_USAGE });
      const run = ctx.runnerServe ?? (async e => (await import("./runner")).runRunner(e));
      const exitCode = await run(env);
      return { exitCode, stdout: "", stderr: "" };
    }

    // `avioos mcp [--profile <name>] [--agent <name>]` — MC3, AG16: stdio bridge to `/mcp`, refuses `--json` (exit 2).
    if (cmd === "mcp") {
      if (json) throw new CliError("input.invalid", "mcp does not support --json", { exitCode: EXIT_USAGE });
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos mcp [--profile <name>] [--agent <name>]", { exitCode: EXIT_USAGE });
      const agent = stringFlag(flags, "agent");
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      const run = ctx.mcp ?? (async (p, plat, ag) => (await import("./mcp")).runMcpBridge(p, { platform: plat, ...(ag !== undefined ? { agent: ag } : {}) }));
      const exitCode = await run(profile, platform, agent);
      return { exitCode, stdout: "", stderr: "" };
    }

    // `avioos agent <create|connect> <name> ...` — AG4, AG6, AG16
    if (cmd === "agent") {
      const sub = rest[0];
      if (sub === "create") {
        const agentName = rest[1] ?? stringFlag(flags, "name");
        if (!agentName || rest.length > 2) {
          throw new CliError(
            "input.invalid",
            "usage: avioos agent create <name> [--description text] [--permissions p1,p2] [--places id1,id2] [--days N]",
            { exitCode: EXIT_USAGE },
          );
        }
        const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
        const description = stringFlag(flags, "description");
        const permRaw = stringFlag(flags, "permissions");
        const permissions = permRaw === undefined ? undefined : permRaw.split(",").map(s => s.trim()).filter(s => s !== "");
        if (permissions !== undefined && permissions.length === 0) {
          throw new CliError("input.invalid", "--permissions must name at least one permission", { exitCode: EXIT_USAGE });
        }
        const atomsRaw = stringFlag(flags, "places") ?? stringFlag(flags, "atoms");
        const atoms = atomsRaw === undefined ? undefined : atomsRaw.split(",").map(s => s.trim()).filter(s => s !== "");
        if (atoms !== undefined && atoms.length === 0) {
          throw new CliError("input.invalid", "--places must name at least one atom", { exitCode: EXIT_USAGE });
        }
        const days = wholeFlag(flags, "days", 1, 365);
        const out = await runApprovalFlow(
          profile,
          { kind: "agent", name: agentName, description, permissions, days, atoms },
          json,
          ownerCtx,
        );
        return ok(out.stdout);
      }

      if (sub === "connect") {
        const agentName = rest[1] ?? stringFlag(flags, "name");
        if (!agentName || rest.length > 2) {
          throw new CliError(
            "input.invalid",
            "usage: avioos agent connect <name> [--host generic|claude-desktop|claude-code]",
            { exitCode: EXIT_USAGE },
          );
        }
        const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: false });
        const host = stringFlag(flags, "host");
        const out = await runAgentConnect(profile, agentName, { host, json, platform });
        return ok(out.stdout);
      }

      throw new CliError("input.invalid", "usage: avioos agent <create|connect> <name> ...", { exitCode: EXIT_USAGE });
    }

    // `avioos profile <create|add|remove>`
    if (cmd === "profile") {
      const sub = rest[0];
      if (sub === "create") {
        const name = rest[1];
        if (name === undefined || rest.length !== 2) {
          throw new CliError("input.invalid", "usage: avioos profile create <name>", { exitCode: EXIT_USAGE });
        }
        const created = await createLocalProfile(profileEnv, name);
        const out = { profile: created.name, done: true as const, kind: "local" as const, port: created.settings.port, origin: created.origin };
        return json ? jsonOut(out) : ok(`Created local profile ${created.name} (port ${created.settings.port}, ${created.origin})\n`);
      }

      if (sub === "add") {
        const name = rest[1];
        const target = rest[2];
        const tokenFile = stringFlag(flags, "token-file");
        const caFile = stringFlag(flags, "ca-file");
        if (name === undefined || target === undefined || rest.length !== 3 || tokenFile === undefined) {
          throw new CliError("input.invalid", "usage: avioos profile add <name> <origin> --token-file <file|->", { exitCode: EXIT_USAGE });
        }
        let token: string;
        if (tokenFile === "-") {
          const bytes = await io.readAll(4096);
          token = bytes.toString("utf8").trim();
        } else {
          const resolved = resolve(tokenFile);
          let st;
          try {
            st = statSync(resolved);
          } catch {
            throw new CliError("input.invalid", `token file ${resolved} does not exist`, { exitCode: EXIT_USAGE });
          }
          if (!st.isFile()) {
            throw new CliError("input.invalid", `token file ${resolved} is not a regular file`, { exitCode: EXIT_USAGE });
          }
          if (st.size > 4096) {
            throw new CliError("input.invalid", "token file exceeds 4096 bytes", { exitCode: EXIT_USAGE });
          }
          token = readFileSync(resolved, "utf8").trim();
        }
        const added = addRemoteProfile(profileEnv, name, target, token, caFile);
        const out = { profile: added.name, done: true as const, kind: "remote" as const, origin: added.origin };
        return json ? jsonOut(out) : ok(`Added remote profile ${added.name} (${added.origin})\n`);
      }

      if (sub === "remove") {
        const name = rest[1];
        if (name === undefined || rest.length !== 2) {
          throw new CliError("input.invalid", "usage: avioos profile remove <name> [--remove-data]", { exitCode: EXIT_USAGE });
        }
        const profile = loadProfile(profileEnv, name);
        if (profile.kind === "remote") {
          removeDirNoFollow(profile.dir, profilesDir(env, platform));
          const note = "The token was removed from this machine only; end it in that avioos's shell.";
          const out = { profile: profile.name, done: true as const, kind: "remote" as const, data_removed: true, note };
          return json ? jsonOut(out) : ok(`Removed remote profile ${profile.name}. ${note}\n`);
        }

        const removeData = flags.get("remove-data") === true;
        if (removeData) {
          if (json) {
            if (flags.get("yes") !== true) {
              throw new CliError("confirm.missing", "pass --yes with --json to confirm removing profile data and key", { exitCode: EXIT_FAIL });
            }
          } else {
            const typed = (await io.readLine(`Type "${profile.name}" to permanently delete its data and key: `, { echo: true })).trim();
            if (typed !== profile.name) {
              throw new CliError("confirm.missing", "confirmation did not match profile name; nothing was removed", { exitCode: EXIT_FAIL });
            }
          }
        }

        stopService(serviceCtx, profile);
        // PT12: sweep dead-owner crash leftovers after confirming no Atom runs and strictly before `--remove-data`.
        await sweepStoppedProfileCrashLeftovers(serviceCtx, profile);
        if (removeData) {
          removeLocalProfileKey(profileEnv, profile);
          removeLocalProfileSocket(profileEnv, profile);
          removeDirNoFollow(profile.dir, profilesDir(env, platform));
        }
        const out = {
          profile: profile.name,
          done: true as const,
          kind: "local" as const,
          data_removed: removeData,
          ...(removeData ? {} : { kept: profile.dir }),
        };
        return json
          ? jsonOut(out)
          : ok(
              removeData
                ? `Removed profile ${profile.name}, its data, and its key.\n`
                : `Stopped and removed service for profile ${profile.name}; data kept in ${profile.dir}.\n`,
            );
      }

      throw new CliError("input.invalid", "usage: avioos profile <create|add|remove> ...", { exitCode: EXIT_USAGE });
    }

    // `avioos profiles`
    if (cmd === "profiles") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos profiles", { exitCode: EXIT_USAGE });
      const all = listProfiles(profileEnv);
      const items = await Promise.all(
        all.map(async p => {
          if (p.kind === "remote") {
            return { name: p.name, kind: "remote" as const, origin: p.origin };
          }
          const svc = queryServiceStatus(serviceCtx, p);
          const running = svc.running || (await probeProfileHealth(p));
          return {
            name: p.name,
            kind: "local" as const,
            port: p.settings.port,
            origin: p.origin,
            running,
            ...(running ? { version: ver.version } : {}),
          };
        }),
      );
      if (json) return jsonOut({ profiles: items });
      if (items.length === 0) return ok("No profiles yet.\n");
      const lines = items.map(item =>
        item.kind === "remote"
          ? `${item.name}\tremote\t${item.origin}`
          : `${item.name}\tlocal\tport ${item.port}\t${item.running ? `running\t${item.version}` : "stopped"}\t${item.origin}`,
      );
      return ok(`${lines.join("\n")}\n`);
    }

    // `avioos start` — DI5, OW5, OW15
    if (cmd === "start") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos start", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "start");
      const started = startService(serviceCtx, profile);
      const out = await finishStartOutput(profile, started, json, ownerCtx);
      return ok(out.stdout);
    }

    // `avioos stop`
    if (cmd === "stop") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos stop", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: false }), "stop");
      const stopped = stopService(serviceCtx, profile);
      await sweepStoppedProfileCrashLeftovers(serviceCtx, profile);
      const out = { profile: profile.name, done: true as const, unit: stopped.unit };
      return json ? jsonOut(out) : ok(`Stopped ${profile.name}.\n`);
    }

    // `avioos status` — DI1, PT16: exit 3 when stopped (not an error, still prints `{ profile, running: false, port, vector_scan }`!).
    if (cmd === "status") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos status", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "status");
      const svc = queryServiceStatus(serviceCtx, profile);
      const healthy = await probeProfileHealth(profile);
      const running = svc.running || healthy;
      const tracking = (ctx.probeTracking ?? probeProcessTracking)({
        platform,
        running,
        servicePid: running ? svc.pid : undefined,
      });
      const vectorScan = (ctx.probeVectorScan ?? (() => probeVecScanBackend({ platform, arch: ctx.arch, execPath: ctx.execPath, dataDirPath: dataDir(env, platform) })))();
      const out = {
        profile: profile.name,
        running,
        ...(running && svc.pid !== undefined ? { pid: svc.pid } : {}),
        port: profile.settings.port,
        ...(running ? { version: ver.version } : {}),
        ...(tracking !== null ? { process_tracking: tracking } : {}),
        vector_scan: vectorScan,
      };
      const code = running ? EXIT_OK : EXIT_STOPPED;
      if (json) return jsonOut(out, code);
      const baseLine = running
        ? `${profile.name}: running${svc.pid !== undefined ? ` (pid ${svc.pid})` : ""}, port ${profile.settings.port}, version ${ver.version}\n`
        : `${profile.name}: stopped (port ${profile.settings.port})\n`;
      const withVec = `${baseLine}vector scan: ${vectorScan}\n`;
      const text = tracking?.degraded ? `${withVec}${CLI_WORDS.processTrackingFallback}\n` : withVec;
      return ok(text, code);
    }

    // `avioos logs` — DI1, DI5: reads from `<profile>/logs/`, `--json` writes one JSON object per line.
    if (cmd === "logs") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos logs [--lines N]", { exitCode: EXIT_USAGE });
      const limit = wholeFlag(flags, "lines", 1, 10_000) ?? 200;
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "logs");
      const entries = readDailyLogs(profile.settings.logs, limit);
      if (json) {
        return ok(entries.length === 0 ? "" : `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
      }
      if (entries.length === 0) return ok("");
      return ok(`${entries.map(e => (e.at ? `${e.at} ${e.level} ${e.message}` : e.message)).join("\n")}\n`);
    }

    // `avioos open [--json]` — DI1, DI5, OW5, OW15
    if (cmd === "open") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos open", { exitCode: EXIT_USAGE });
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      const out = await runOpenCommand(profile, json, ownerCtx);
      return ok(out.stdout);
    }

    // `avioos setup [--json] [--password-stdin] [--name <name>]` — OW7
    if (cmd === "setup") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos setup [--name <name>] [--password-stdin]", { exitCode: EXIT_USAGE });
      const passwordStdin = flags.get("password-stdin") === true;
      const nameFlag = stringFlag(flags, "name");
      // Container mode (DI12 / OW7): AVIOOS_STORE set without AVIOOS_SOCKET, AVIOOS_SETTINGS, or --profile.
      const containerMode = parsed.profile === undefined && Boolean(env.AVIOOS_STORE) && !env.AVIOOS_SOCKET && !env.AVIOOS_SETTINGS;
      const profile = containerMode
        ? null
        : requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "setup");
      const out = await runSetupCommand(profile, { json, passwordStdin, nameFlag }, ownerCtx);
      return ok(out.stdout);
    }

    // `avioos recover [--user <name>] [--json] [--password-stdin]` — OW9
    if (cmd === "recover") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos recover [--user <name>] [--password-stdin]", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "recover");
      const out = await runRecoverCommand(
        profile,
        { user: stringFlag(flags, "user"), json, passwordStdin: flags.get("password-stdin") === true },
        ownerCtx,
      );
      return ok(out.stdout);
    }

    // `avioos setup-code` — DI1, DI5: prints active setup code (`{ code, until }` with `--json`).
    if (cmd === "setup-code") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos setup-code", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "setup-code");
      const setupPath = `${profile.settings.store}.setup`;
      const raw = readOwnerOnlyFile(setupPath, "setup code file");
      if (raw === null || raw.trim() === "") {
        throw new CliError("setup.refused", `no active setup code for profile ${profile.name}`, { exitCode: EXIT_FAIL });
      }
      const st = statSync(setupPath);
      const untilMs = st.mtimeMs + 3600_000;
      if (Date.now() > untilMs) {
        throw new CliError("setup.refused", `setup code for profile ${profile.name} has expired`, { exitCode: EXIT_FAIL });
      }
      const code = raw.trim();
      const until = new Date(untilMs).toISOString();
      if (json) return jsonOut({ code, until });
      return ok(`${code}\n`);
    }

    // `avioos login` — DI8, OW13, OW14
    if (cmd === "login") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos login [--permissions p1,p2] [--days N] [--name label] [--password]", { exitCode: EXIT_USAGE });
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      const permRaw = stringFlag(flags, "permissions");
      const permissions = permRaw === undefined ? undefined : permRaw.split(",").map(s => s.trim()).filter(s => s !== "");
      if (permissions !== undefined && permissions.length === 0) {
        throw new CliError("input.invalid", "--permissions must name at least one permission", { exitCode: EXIT_USAGE });
      }
      const days = wholeFlag(flags, "days", 1, 365);
      const label = stringFlag(flags, "name");
      if (flags.get("password") === true) {
        const result = await loginProfile(profile, io, { permissions, days, label });
        return json ? jsonOut(result) : ok(`Logged in to ${result.profile} as ${result.user} (token ${result.token_id}, expires ${result.ends}).\n`);
      }
      const out = await runApprovalFlow(
        profile,
        { kind: "login", name: label ?? `avioos-cli-${profile.name}`, permissions, days },
        json,
        ownerCtx,
      );
      return ok(out.stdout);
    }

    // `avioos key <list|create|revoke>` (and `token` alias) — DI8, OW13, OW14, #203
    if (cmd === "key" || cmd === "token") {
      const sub = rest[0];
      if (sub === "help") {
        if (json) throw new CliError("input.invalid", "command required", { exitCode: EXIT_USAGE });
        return ok(KEY_HELP_TEXT);
      }
      if (sub !== "list" && sub !== "create" && sub !== "revoke") {
        throw new CliError("input.invalid", `usage: avioos ${cmd} <list|create|revoke>`, { exitCode: EXIT_USAGE });
      }
      const usePassword = flags.get("password") === true;
      const useApprove = flags.get("approve") === true;
      if (sub === "list") {
        if (rest.length !== 1) throw new CliError("input.invalid", `usage: avioos ${cmd} list [--approve | --password]`, { exitCode: EXIT_USAGE });
        if (usePassword && useApprove) {
          throw new CliError("input.invalid", "choose either --approve or --password", { exitCode: EXIT_USAGE });
        }
        // #203: `avioos key list` never opens a browser approval implicitly.
        if (!usePassword && !useApprove) {
          return json ? jsonOut({ hint: CLI_WORDS.keyListHint }) : ok(`${CLI_WORDS.keyListHint}\n`);
        }
        const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
        if (usePassword) {
          const listed = await listUserTokens(profile, io);
          if (json) return jsonOut(listed);
          if (listed.tokens.length === 0) return ok("No tokens.\n");
          return ok(`${listed.tokens.map(t => `${t.id}\t${t.name}\t${t.permissions.join(",")}\t${t.ends}`).join("\n")}\n`);
        }
        const out = await runApprovalFlow(profile, { kind: "key_list" }, json, ownerCtx);
        return { exitCode: EXIT_OK, stdout: out.stdout, stderr: out.stderr ?? "" };
      }
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      if (sub === "create") {
        const label = rest[1] ?? stringFlag(flags, "name");
        const permRaw = stringFlag(flags, "permissions");
        if (!label) {
          throw new CliError("input.invalid", `usage: avioos ${cmd} create --name <program> [--permissions p1,p2] [--days N] [--places id1,id2]`, { exitCode: EXIT_USAGE });
        }
        if (usePassword && !permRaw) {
          throw new CliError("input.invalid", `usage: avioos ${cmd} create <name> --permissions p1,p2 [--days N] [--atoms id1,id2]`, { exitCode: EXIT_USAGE });
        }
        const permissions = permRaw === undefined ? ["atom.get", "atom.list"] : permRaw.split(",").map(s => s.trim()).filter(s => s !== "");
        if (permissions.length === 0) throw new CliError("input.invalid", "--permissions must not be empty", { exitCode: EXIT_USAGE });
        const days = wholeFlag(flags, "days", 1, 365);
        const atomsRaw = stringFlag(flags, "places") ?? stringFlag(flags, "atoms");
        const atoms = atomsRaw === undefined ? undefined : atomsRaw.split(",").map(s => s.trim()).filter(s => s !== "");
        if (usePassword) {
          const created = await createUserToken(profile, io, { name: label, permissions, days, atoms });
          return json ? jsonOut(created) : ok(`${created.token}\n`);
        }
        const out = await runApprovalFlow(profile, { kind: "key", name: label, permissions, days, atoms }, json, ownerCtx);
        return { exitCode: EXIT_OK, stdout: out.stdout, stderr: out.stderr ?? "" };
      }
      const tokenId = rest[1];
      if (!tokenId || rest.length !== 2) throw new CliError("input.invalid", `usage: avioos ${cmd} revoke <id>`, { exitCode: EXIT_USAGE });
      seg(tokenId);
      if (usePassword) {
        const revoked = await revokeUserToken(profile, io, tokenId);
        return json ? jsonOut(revoked) : ok(`Revoked token ${revoked.id}.\n`);
      }
      const out = await runApprovalFlow(profile, { kind: "key_revoke", tokenId }, json, ownerCtx);
      return { exitCode: EXIT_OK, stdout: out.stdout, stderr: out.stderr ?? "" };
    }

    // `avioos ls [path]` — DI8
    if (cmd === "ls") {
      if (rest.length > 1) throw new CliError("input.invalid", "usage: avioos ls [path]", { exitCode: EXIT_USAGE });
      const limit = wholeFlag(flags, "limit", 1, 1000);
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      const client = clientFor(profile);
      const target = rest[0];
      let page: Page;
      if (target === undefined || target === "/") {
        page = await client.json<Page>({ path: limit !== undefined ? `/api/v1/roots?limit=${limit}` : "/api/v1/roots" });
      } else {
        const atom = await resolveAtomArg(client, target);
        page = await client.json<Page>({
          path: limit !== undefined ? `/api/v1/atoms/${seg(atom.id)}/children?limit=${limit}` : `/api/v1/atoms/${seg(atom.id)}/children`,
        });
      }
      if (json) return jsonOut(page);
      const stderr = page.next !== null ? "More items follow.\n" : "";
      if (page.atoms.length === 0) return { exitCode: EXIT_OK, stdout: "", stderr };
      return { exitCode: EXIT_OK, stdout: `${page.atoms.map(a => `${a.id}\t${a.type}\t${a.name}`).join("\n")}\n`, stderr };
    }

    // `avioos get <id or path>` — DI8
    if (cmd === "get") {
      if (rest.length !== 1) throw new CliError("input.invalid", "usage: avioos get <id or path>", { exitCode: EXIT_USAGE });
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      const client = clientFor(profile);
      const atom = await resolveAtomArg(client, rest[0]!);
      if (json) return jsonOut(atom);
      return ok(`${JSON.stringify(atom, null, 2)}\n`);
    }

    // `avioos search <q>` — DI8, SC8, SR6
    if (cmd === "search") {
      const q = rest.join(" ").trim();
      if (q === "") throw new CliError("input.invalid", "usage: avioos search <q> [--in names|text|all] [--limit N]", { exitCode: EXIT_USAGE });
      const within = stringFlag(flags, "in");
      if (within !== undefined && within !== "names" && within !== "text" && within !== "all") {
        throw new CliError("input.invalid", "--in must be names, text, or all", { exitCode: EXIT_USAGE });
      }
      const limit = wholeFlag(flags, "limit", 1, 50);
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      const client = clientFor(profile);
      const found = await client.json<Found>({
        method: "POST",
        path: "/api/v1/search",
        body: {
          q,
          ...(within !== undefined ? { in: within } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      });
      if (json) return jsonOut(found);
      if (found.atoms.length === 0) return ok("No matches.\n");
      const lines = found.atoms.map(a => {
        const extra = a as unknown as { names?: string[]; passage?: string };
        const way = Array.isArray(extra.names) && extra.names.length > 0 ? extra.names.join(" / ") : a.name;
        const snippet = typeof extra.passage === "string" ? `\n  ${extra.passage}` : "";
        return `${a.id}\t[${a.found}]\t${way}${snippet}`;
      });
      return ok(`${lines.join("\n")}\n`);
    }

    // `avioos vault set <name>` — DI8, VT3
    if (cmd === "vault") {
      const sub = rest[0];
      const secretName = rest[1];
      if (sub !== "set" || !secretName || rest.length !== 2) {
        throw new CliError("input.invalid", "usage: avioos vault set <name> [--description text]", { exitCode: EXIT_USAGE });
      }
      const encodedName = seg(secretName);
      const description = stringFlag(flags, "description");
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      // Verify token exists before prompting for a secret value.
      readProfileToken(profile);
      const client = clientFor(profile, platform);
      const value = await readVaultSecretValue(io);
      const saved = await client.json<{ name: string; version: number; description?: string }>({
        method: "PUT",
        path: `/api/v1/vault/${encodedName}`,
        body: { value, ...(description !== undefined ? { description } : {}) },
      });
      // DI8: never print, log, or return the secret value anywhere (including --json).
      const out = { profile: profile.name, done: true as const, name: saved.name ?? secretName, version: saved.version };
      return json ? jsonOut(out) : ok(`Saved secret ${out.name} (version ${out.version}).\n`);
    }

    // `avioos channel [stable|beta]` — DI1, DI9: switch installation channel (refusing dev as `release.channel`).
    if (cmd === "channel") {
      if (rest.length > 1) {
        throw new CliError("input.invalid", "usage: avioos channel [stable|beta]", { exitCode: EXIT_USAGE });
      }
      const chPath = channelFilePath(env, platform);
      const currentStored = ver.channel === "dev" ? null : readOwnerOnlyFile(chPath, "channel file")?.trim() ?? null;
      const effectiveCurrent =
        ver.channel === "dev"
          ? "dev"
          : currentStored === "stable" || currentStored === "beta"
            ? currentStored
            : ver.channel;
      if (rest.length === 0) {
        const out = { done: true as const, channel: effectiveCurrent };
        return json ? jsonOut(out) : ok(`${effectiveCurrent}\n`);
      }
      const nextChannel = validateChannelSwitch(ver.channel, rest[0]!);
      ensurePrivateDir(dataDir(env, platform));
      writePrivateFile(chPath, `${nextChannel}\n`);
      const out = { done: true as const, channel: nextChannel };
      return json ? jsonOut(out) : ok(`Switched installation channel to ${nextChannel}.\n`);
    }

    // `avioos updates [on|off]` — DI9: installation-wide daily update check toggle (never edits AVIOOS_UPDATES).
    if (cmd === "updates") {
      if (rest.length > 1) throw new CliError("input.invalid", "usage: avioos updates [on|off]", { exitCode: EXIT_USAGE });
      if (rest.length === 0) {
        const enabled = readUpdatesEnabled(env, platform);
        const out = { done: true as const, updates: enabled ? ("on" as const) : ("off" as const) };
        return json ? jsonOut(out) : ok(`${out.updates}\n`);
      }
      const mode = rest[0]!.toLowerCase();
      if (mode !== "on" && mode !== "off") {
        throw new CliError("input.invalid", "usage: avioos updates [on|off]", { exitCode: EXIT_USAGE });
      }
      writeUpdatesEnabled(env, platform, mode === "on");
      const out = { done: true as const, updates: mode as "on" | "off" };
      return json ? jsonOut(out) : ok(`Update checks turned ${mode}.\n`);
    }

    // `avioos feed [<url>|default]` — DI9: installation-wide HTTPS update feed URL.
    if (cmd === "feed") {
      if (rest.length > 1) throw new CliError("input.invalid", "usage: avioos feed [<url>|default]", { exitCode: EXIT_USAGE });
      if (rest.length === 0) {
        const feed = readFeedUrl(env, platform);
        const out = { done: true as const, feed };
        return json ? jsonOut(out) : ok(`${feed}\n`);
      }
      const nextFeed = writeFeedUrl(env, platform, rest[0]!);
      const out = { done: true as const, feed: nextFeed };
      return json ? jsonOut(out) : ok(`Update feed set to ${nextFeed}.\n`);
    }

    // DI10: a person who waits is told each step on stderr; a program that asked with `--json` is told the result alone.
    const sayer = () =>
      updateSayer(
        ctx.writeStderr ?? (text => void process.stderr.write(text)),
        (ctx.stderrIsTTY ?? Boolean(process.stderr.isTTY)) && env.TERM !== "dumb",
      );
    // An update says what it waits for before the wait, and with `--json` nothing is said: the service manager's own notice is not needed.
    const toldAlready: ServiceContext = { ...serviceCtx, notice: () => {} };

    // `avioos update` — DI1, DI10: verified atomic update + restart of running local profiles.
    if (cmd === "update") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos update", { exitCode: EXIT_USAGE });
      const says = json ? null : sayer();
      const outcome = await performUpdate({
        env,
        platform,
        arch: ctx.arch,
        target: ctx.target,
        osVersion: ctx.osVersion,
        kernel: ctx.kernel,
        plistPath: ctx.plistPath,
        execPath,
        currentVersion: ver.version,
        binaryChannel: ver.channel,
        serviceCtx: toldAlready,
        profileEnv,
        roots: ctx.roots,
        ca: ctx.ca,
        now: ctx.now,
        fetchBytes: ctx.fetchBytes,
        isHomebrew: ctx.isHomebrew,
        isManaged: ctx.isManaged,
        appleTeamId: ctx.appleTeamId,
        ...(says !== null ? { onStep: says.say } : {}),
      }).finally(() => says?.end());
      const out = {
        updated: outcome.updated,
        from: outcome.from,
        to: outcome.to,
        ...(outcome.notRestarted !== undefined ? { not_restarted: outcome.notRestarted } : {}),
        ...(outcome.notice !== undefined ? { notice: outcome.notice, message: outcome.message } : {}),
      };
      if (json) return jsonOut(out);
      if (outcome.notice === "system.too_old" && outcome.message) return ok(`${outcome.message}\n`);
      const noticeLine = outcome.notice !== undefined ? `Note: ${outcome.message}\n` : "";
      if (!outcome.updated) return ok(`${noticeLine}Already up to date (${outcome.from}).\n`);
      return ok(`${noticeLine}Updated avioos from ${outcome.from} to ${outcome.to}.\n`);
    }

    // `avioos rollback [--store]` — DI1, DI10: put `avioos.previous` back; `--store` requires typed confirmation.
    if (cmd === "rollback") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos rollback [--store]", { exitCode: EXIT_USAGE });
      const restoreStore = flags.get("store") === true;
      // Validate Homebrew, managed, unbundled macOS, and previous version/signature BEFORE prompting for confirmation.
      const says = json ? null : sayer();
      const prevPath = precheckRollback({
        env,
        platform,
        execPath,
        binaryChannel: ver.channel,
        serviceCtx,
        ...(says !== null ? { onStep: says.say } : {}),
        isHomebrew: ctx.isHomebrew,
        isManaged: ctx.isManaged,
        appleTeamId: ctx.appleTeamId,
      });
      const prevMaxFmt = ctx.previousMaxFormat ?? probePreviousFormat(prevPath, serviceCtx.runner);
      // One started by hand (`avioos serve`) is not stopped by a rollback: it goes on as the newer version, and would go on writing
      // where a copy was put. One that takes the call and says nothing is there as well.
      const probeLocalServices = async (): Promise<{ byHand: Set<string>; statuses: Array<{ profile: LocalProfile; status: ReturnType<typeof queryServiceStatus> }> }> => {
        const byHand = new Set<string>();
        const statuses: Array<{ profile: LocalProfile; status: ReturnType<typeof queryServiceStatus> }> = [];
        for (const p of listProfiles(profileEnv)) {
          if (p.kind !== "local") continue;
          const status = queryServiceStatus(serviceCtx, p);
          statuses.push({ profile: p, status });
          if (status.running || unsure(serviceCtx, p, status)) continue;
          if (await probeProfileRunning(p)) byHand.add(p.name);
        }
        return { byHand, statuses };
      };
      let agreed: RollbackStore[] | undefined;
      if (restoreStore) {
        if (json) {
          if (flags.get("yes") !== true) {
            throw new CliError("confirm.missing", "pass --yes with --json to confirm putting pre-upgrade stores back", { exitCode: EXIT_FAIL });
          }
        } else {
          agreed = rollbackStores(profileEnv, prevMaxFmt);
          const { byHand, statuses } = await probeLocalServices();
          const held = agreed.find(one => one.does === "copy" && byHand.has(one.name));
          if (held !== undefined) throw new CliError("server.failed", CLI_WORDS.rollbackByHand(held.name), { exitCode: EXIT_FAIL });
          // DI10 (#285): refuse before asking the user to confirm if this command runs inside a service it will stop.
          const insideBeforePrompt = findSelfStoppingProfile(
            platform,
            statuses.filter(entry => !byHand.has(entry.profile.name)),
            ctx.caller,
          );
          if (insideBeforePrompt !== null) {
            throw new CliError("server.failed", CLI_WORDS.rollbackFromInside(insideBeforePrompt, true), { exitCode: EXIT_FAIL });
          }
          const lines = agreed.flatMap(one => {
            if (byHand.has(one.name)) return [CLI_WORDS.rollbackStoreByHand(one.name)];
            switch (one.does) {
              case "copy":
                return [`  - ${one.name}: format ${one.copy.format} backup from ${one.copy.mtime.toISOString()}${CLI_WORDS.rollbackOver[one.over]}`];
              case "stays":
                return [CLI_WORDS.rollbackStoreStays(one.name)];
              case "newer":
                return [CLI_WORDS.rollbackStoreNewer(one.name)];
              case "broken":
                return [CLI_WORDS.rollbackStoreBroken(one.name)];
              case "unread":
                return [CLI_WORDS.rollbackStoreUnread(one.name)];
              case "elsewhere":
                return [CLI_WORDS.rollbackStoreElsewhere(one.name)];
              case "none":
                return [];
            }
          });
          const prompt =
            (agreed.some(one => one.does === "copy")
              ? `Warning: putting the store back will permanently lose everything written since the copy was made, ` +
                `and tokens and sessions ended, passwords changed, and users and secrets removed since will come back as they were then.\n`
              : `${CLI_WORDS.rollbackNoStore}\n`) +
            lines.map(line => `${line}\n`).join("") +
            `Type "rollback" to continue: `;
          const typed = (await io.readLine(prompt, { echo: true })).trim();
          if (typed !== "rollback") {
            throw new CliError("confirm.missing", "confirmation did not match; nothing was rolled back", { exitCode: EXIT_FAIL });
          }
        }
      }
      const outcome = performRollback({
        env,
        platform,
        execPath,
        currentVersion: ver.version,
        binaryChannel: ver.channel,
        serviceCtx: json ? toldAlready : serviceCtx,
        ...(says !== null ? { onStep: says.say } : {}),
        profileEnv,
        restoreStore,
        ...(agreed !== undefined ? { agreed } : {}),
        // Asked again after the question: one may have been started, or stopped, while the person read it.
        byHand: (await probeLocalServices()).byHand,
        probeVersion: ctx.probeVersion,
        previousMaxFormat: prevMaxFmt,
        isHomebrew: ctx.isHomebrew,
        isManaged: ctx.isManaged,
        appleTeamId: ctx.appleTeamId,
        caller: ctx.caller,
      });
      const { start, newerStore, noCopy, byHand: runsOn } = outcome.off;
      const stopped = [...start, ...newerStore, ...noCopy];
      const storesPutBack = outcome.restoredStores.map(({ profile, copied }) => ({ profile, copied: copied.toISOString() }));
      const out = {
        from: outcome.from,
        to: outcome.to,
        store: outcome.store,
        ...(storesPutBack.length > 0 ? { stores_put_back: storesPutBack } : {}),
        ...(stopped.length > 0 ? { stopped } : {}),
        ...(runsOn.length > 0 ? { by_hand: runsOn } : {}),
      };
      if (json) return jsonOut(out);
      const said = offSaid(outcome.off);
      return ok(`Rolled back avioos from ${outcome.from} to ${outcome.to} (store: ${outcome.store}).${said === "" ? "" : `\n${said}`}\n`);
    }

    // `avioos export [--profile <name> | --store <path> | --store-file <file>] [--out <file>] [--archives <dir>] [--json]` — CL6, CL7 (ST8).
    if (cmd === "export") {
      if (rest.length > 0) {
        throw new CliError(
          "input.invalid",
          "usage: avioos export [--profile <name> | --store <path> | --store-file <file>] [--out <file>] [--archives <dir>] [--json]",
          { exitCode: EXIT_USAGE },
        );
      }
      const outPath = stringFlag(flags, "out");
      const captured: string[] = [];
      const streamWriter =
        outPath !== undefined && outPath !== "-"
          ? undefined
          : (ctx.writeStdout ??
            ((chunk: string) => {
              captured.push(chunk);
            }));
      const outcome = await exportStore({
        profile: parsed.profile,
        store: stringFlag(flags, "store"),
        storeFile: stringFlag(flags, "store-file"),
        out: outPath,
        archives: stringFlag(flags, "archives"),
        json,
        env,
        profileEnv,
        now: ctx.now,
        writeStdout: streamWriter,
      });
      if (outPath === undefined || outPath === "-") {
        return ok(ctx.writeStdout ? "" : captured.join(""));
      }
      if (json) return jsonOut(outcome);
      const linkNote = outcome.links > 0 ? `, ${outcome.links} link${outcome.links === 1 ? "" : "s"}` : "";
      const archNote = outcome.archives > 0 ? ` and ${outcome.archives} archive${outcome.archives === 1 ? "" : "s"}` : "";
      return ok(`Exported ${outcome.atoms} atom${outcome.atoms === 1 ? "" : "s"}${linkNote}${archNote} to ${outcome.out} (sha256: ${outcome.sha256}).\n`);
    }

    // `avioos import [--store <path> | --store-file <file> | --profile <name>] [--in <file>] [--archives <dir>] [--json]` — CL6, CL7 (ST8).
    if (cmd === "import") {
      if (rest.length > 0) {
        throw new CliError(
          "input.invalid",
          "usage: avioos import [--store <path> | --store-file <file> | --profile <name>] [--in <file>] [--archives <dir>] [--json]",
          { exitCode: EXIT_USAGE },
        );
      }
      const outcome = await importStore({
        profile: parsed.profile,
        store: stringFlag(flags, "store"),
        storeFile: stringFlag(flags, "store-file"),
        inPath: stringFlag(flags, "in"),
        archives: stringFlag(flags, "archives"),
        env,
        profileEnv,
        now: ctx.now,
        stdinBytes: ctx.stdinBytes,
      });
      if (json) return jsonOut(outcome);
      const linkNote = outcome.links > 0 ? `, ${outcome.links} link${outcome.links === 1 ? "" : "s"}` : "";
      const archNote = outcome.archives > 0 ? ` and ${outcome.archives} archive${outcome.archives === 1 ? "" : "s"}` : "";
      return ok(`Imported ${outcome.atoms} atom${outcome.atoms === 1 ? "" : "s"}${linkNote}${archNote} into ${outcome.store}.\n`);
    }

    // `avioos uninstall [--remove-data]` — DI1, DI13: remove services and program; `--remove-data` requires typed `remove`.
    if (cmd === "uninstall") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos uninstall [--remove-data]", { exitCode: EXIT_USAGE });
      const removeData = flags.get("remove-data") === true;
      if (removeData) {
        if (json) {
          if (flags.get("yes") !== true) {
            throw new CliError("confirm.missing", "pass --yes with --json to confirm removing all profile data and keys", { exitCode: EXIT_FAIL });
          }
        } else {
          const typed = (await io.readLine('Type "remove" to permanently delete all avioos profile folders and keys: ', { echo: true })).trim();
          if (typed !== "remove") {
            throw new CliError("confirm.missing", "confirmation did not match; nothing was removed", { exitCode: EXIT_FAIL });
          }
        }
      }
      const outcome = await performUninstall({
        env,
        platform,
        execPath,
        serviceCtx,
        profileEnv,
        removeData,
        isHomebrew: ctx.isHomebrew,
      });
      const out = { removed: outcome.removed, kept: outcome.kept };
      if (json) return jsonOut(out);
      const hbNote = outcome.homebrew ? "\nProgram was installed via Homebrew; remove it with: brew uninstall avioos" : "";
      const dataKept = outcome.homebrewProgram
        ? outcome.kept.filter(k => k !== outcome.homebrewProgram)
        : outcome.kept;
      const keptLabel = !removeData ? "Profile data and keys were kept:" : "Kept:";
      const keptNote = dataKept.length > 0 ? `\n${keptLabel}\n${dataKept.map(k => `  ${k}`).join("\n")}` : "";
      return ok(`Uninstalled avioos.${hbNote}${keptNote}\n`);
    }

    const safeCmd = cmd.includes("://") || cmd.includes("@") ? "(redacted)" : JSON.stringify(cmd);
    throw new CliError("input.invalid", `unknown command ${safeCmd}`, { exitCode: EXIT_USAGE });
  } catch (error) {
    return failOut(asCliError(error), json);
  }
}

export { DEFAULT_PROFILE };

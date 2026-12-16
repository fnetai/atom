// DI1, DI3, DI4, DI5, DI8: command parser and dispatcher for `avioos`.
// Pure async `dispatch(argv, ctx)` returns `{ exitCode, stdout, stderr }` so every command,
// exit code (0/1/2/3), `--json` shape, and failure output is directly testable in unit tests.

import { existsSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import type { Atom, Found, Page } from "../../contract/model";
import type { KeychainStore } from "../server/keychain";
import { readDailyLogs } from "../server/logs";
import { clientFor, probeProfileHealth, seg, throwApiError, type ProfileClient } from "./client";
import { asCliError, CliError, EXIT_FAIL, EXIT_OK, EXIT_STOPPED, EXIT_USAGE } from "./errors";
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
  resolveProfile,
  writePrivateFile,
  type LocalProfile,
  type Profile,
  type ProfileEnv,
} from "./profiles";
import { readVaultSecretValue, systemPromptIO, type PromptIO } from "./prompt";
import { validateChannelSwitch } from "./release";
import {
  defaultCommandRunner,
  openInBrowser,
  queryServiceStatus,
  startService,
  stopService,
  type CommandRunner,
  type ServiceContext,
} from "./service";
import { versionInfo, type ReleaseChannel, type VersionInfo } from "./version";

export interface DispatchContext {
  env?: EnvMap;
  platform?: NodeJS.Platform;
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

const BOOLEAN_FLAGS = new Set(["json", "help", "h", "version", "V", "remove-data", "yes"]);
const VALUE_FLAGS = new Set([
  "profile",
  "token-file",
  "ca-file",
  "permissions",
  "days",
  "name",
  "lines",
  "in",
  "limit",
  "description",
  "atoms",
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  let endOfFlags = false;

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
      if (BOOLEAN_FLAGS.has(key)) {
        if (inline !== undefined) throw new CliError("input.invalid", `--${key} takes no value`, { exitCode: EXIT_USAGE });
        flags.set(key, true);
        continue;
      }
      if (VALUE_FLAGS.has(key)) {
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
  serve                        Run Atom as a server (reads AVIOOS_* settings)
  profile create <name>        Create a local profile
  profile add <name> <origin>  Add a remote profile (--token-file <file|-> [--ca-file <path>])
  profile remove <name>        Stop & remove profile service (--remove-data to delete data & key)
  profiles                     List local and remote profiles
  start                        Install and start the local profile's service
  stop                         Stop and remove the local profile's service
  status                       Show whether the profile is running (exit 3 if stopped)
  logs                         Show recent lines from the profile's daily logs
  open                         Open the profile's shell in the browser
  setup-code                   Print the active setup code for the local profile
  login                        Sign in interactively and save a CLI token (0600)
  token list|create|revoke     Manage tokens (signs in interactively each time)
  ls [path]                    List roots or children of an atom
  get <id or path>             Read an atom
  search <q>                   Search atoms by name and text
  vault set <name>             Write a vault secret (no echo at TTY, or stdin <= 32 KiB)
  channel [stable|beta]        Show or switch the release channel (never to/from dev)
  --version                    Show version, channel, and commit
`;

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
    for (;;) {
      const basePath: string = i === 0 ? "/api/v1/roots" : `/api/v1/atoms/${seg(current!.id)}/children`;
      const query: string = after === null ? `${basePath}?limit=100` : `${basePath}?limit=100&after=${seg(after)}`;
      const page: Page = await client.json<Page>({ path: query });
      const match = page.atoms.find(a => a.name === wanted);
      if (match !== undefined) {
        found = match;
        break;
      }
      if (page.next === null) break;
      after = page.next;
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
    } catch {
      // Throw original 404 below.
    }
  }
  // Surface the original API error code without a duplicate round-trip.
  throwApiError(direct);
}

/** Main testable CLI entry point (DI1, DI3, DI4, DI5, DI8). */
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

  const profileEnv: ProfileEnv = { env, platform, channel, keychain: ctx.keychain, isPortFree: ctx.isPortFree };
  const serviceCtx: ServiceContext = { env, platform, execPath, uid, user, runner };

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

    // `avioos serve` — refuses `--json` (DI1).
    if (cmd === "serve") {
      if (json) throw new CliError("input.invalid", "serve does not support --json", { exitCode: EXIT_USAGE });
      if (rest.length > 0) throw new CliError("input.invalid", `unexpected argument ${JSON.stringify(rest[0])}`, { exitCode: EXIT_USAGE });
      const run = ctx.serve ?? (async e => (await import("./serve")).runServe(e));
      const exitCode = await run(env);
      return { exitCode, stdout: "", stderr: "" };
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
        if (removeData) {
          removeLocalProfileKey(profileEnv, profile);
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

    // `avioos start`
    if (cmd === "start") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos start", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "start");
      const started = startService(serviceCtx, profile);
      const out = {
        profile: profile.name,
        done: true as const,
        unit: started.unit,
        port: profile.settings.port,
        origin: profile.origin,
        ...(started.lingerWarning ? { linger_warning: started.lingerWarning } : {}),
      };
      if (json) return jsonOut(out);
      const warn = started.lingerWarning ? `\nWarning: ${started.lingerWarning}` : "";
      return ok(`Started ${profile.name} (${profile.origin})${warn}\n`);
    }

    // `avioos stop`
    if (cmd === "stop") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos stop", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: false }), "stop");
      const stopped = stopService(serviceCtx, profile);
      const out = { profile: profile.name, done: true as const, unit: stopped.unit };
      return json ? jsonOut(out) : ok(`Stopped ${profile.name}.\n`);
    }

    // `avioos status` — DI1: exit 3 when stopped (not an error, still prints `{ profile, running: false, port }`!).
    if (cmd === "status") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos status", { exitCode: EXIT_USAGE });
      const profile = requireLocal(await resolveProfile(profileEnv, parsed.profile, { createDefault: true }), "status");
      const svc = queryServiceStatus(serviceCtx, profile);
      const healthy = await probeProfileHealth(profile);
      const running = svc.running || healthy;
      const out = {
        profile: profile.name,
        running,
        ...(running && svc.pid !== undefined ? { pid: svc.pid } : {}),
        port: profile.settings.port,
        ...(running ? { version: ver.version } : {}),
      };
      const code = running ? EXIT_OK : EXIT_STOPPED;
      if (json) return jsonOut(out, code);
      const text = running
        ? `${profile.name}: running${svc.pid !== undefined ? ` (pid ${svc.pid})` : ""}, port ${profile.settings.port}, version ${ver.version}\n`
        : `${profile.name}: stopped (port ${profile.settings.port})\n`;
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

    // `avioos open` — DI1, DI5: refuses `--json`, never puts setup code or token in URL.
    if (cmd === "open") {
      if (json) throw new CliError("input.invalid", "open does not support --json", { exitCode: EXIT_USAGE });
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos open", { exitCode: EXIT_USAGE });
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      if (profile.origin.startsWith("unix:")) {
        throw new CliError("input.invalid", "cannot open a unix: tunnel profile in a browser", { exitCode: EXIT_USAGE });
      }
      openInBrowser(serviceCtx, profile.origin);
      return ok(`Opened ${profile.origin}\n`);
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

    // `avioos login` — DI8
    if (cmd === "login") {
      if (rest.length > 0) throw new CliError("input.invalid", "usage: avioos login [--permissions p1,p2] [--days N] [--name label]", { exitCode: EXIT_USAGE });
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      const permRaw = stringFlag(flags, "permissions");
      const permissions = permRaw === undefined ? undefined : permRaw.split(",").map(s => s.trim()).filter(s => s !== "");
      if (permissions !== undefined && permissions.length === 0) {
        throw new CliError("input.invalid", "--permissions must name at least one permission", { exitCode: EXIT_USAGE });
      }
      const days = wholeFlag(flags, "days", 1, 365);
      const label = stringFlag(flags, "name");
      const result = await loginProfile(profile, io, { permissions, days, label });
      return json ? jsonOut(result) : ok(`Logged in to ${result.profile} as ${result.user} (token ${result.token_id}, expires ${result.ends}).\n`);
    }

    // `avioos token <list|create|revoke>` — DI8: always signs in fresh, never uses profile token.
    if (cmd === "token") {
      const sub = rest[0];
      if (sub !== "list" && sub !== "create" && sub !== "revoke") {
        throw new CliError("input.invalid", "usage: avioos token <list|create|revoke>", { exitCode: EXIT_USAGE });
      }
      const profile = await resolveProfile(profileEnv, parsed.profile, { createDefault: true });
      if (sub === "list") {
        if (rest.length !== 1) throw new CliError("input.invalid", "usage: avioos token list", { exitCode: EXIT_USAGE });
        const listed = await listUserTokens(profile, io);
        if (json) return jsonOut(listed);
        if (listed.tokens.length === 0) return ok("No tokens.\n");
        return ok(`${listed.tokens.map(t => `${t.id}\t${t.name}\t${t.permissions.join(",")}\t${t.ends}`).join("\n")}\n`);
      }
      if (sub === "create") {
        const label = rest[1] ?? stringFlag(flags, "name");
        const permRaw = stringFlag(flags, "permissions");
        if (!label || !permRaw) {
          throw new CliError("input.invalid", "usage: avioos token create <name> --permissions p1,p2 [--days N] [--atoms id1,id2]", { exitCode: EXIT_USAGE });
        }
        const permissions = permRaw.split(",").map(s => s.trim()).filter(s => s !== "");
        if (permissions.length === 0) throw new CliError("input.invalid", "--permissions must not be empty", { exitCode: EXIT_USAGE });
        const days = wholeFlag(flags, "days", 1, 365);
        const atomsRaw = stringFlag(flags, "atoms");
        const atoms = atomsRaw === undefined ? undefined : atomsRaw.split(",").map(s => s.trim()).filter(s => s !== "");
        const created = await createUserToken(profile, io, { name: label, permissions, days, atoms });
        return json ? jsonOut(created) : ok(`${created.token}\n`);
      }
      const tokenId = rest[1];
      if (!tokenId || rest.length !== 2) throw new CliError("input.invalid", "usage: avioos token revoke <id>", { exitCode: EXIT_USAGE });
      const revoked = await revokeUserToken(profile, io, tokenId);
      return json ? jsonOut(revoked) : ok(`Revoked token ${revoked.id}.\n`);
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
      if (page.atoms.length === 0) return ok("");
      return ok(`${page.atoms.map(a => `${a.id}\t${a.type}\t${a.name}`).join("\n")}\n`);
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

    throw new CliError("input.invalid", `unknown command ${JSON.stringify(cmd)}`, { exitCode: EXIT_USAGE });
  } catch (error) {
    return failOut(asCliError(error), json);
  }
}

export { DEFAULT_PROFILE };

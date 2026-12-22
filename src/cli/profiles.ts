// DI3, DI4: local and remote avioos profiles — creation, listing, loading, token storage, and removal.

import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AtomError } from "../../contract/model";
import { macKeychain, PROFILE_NAME_RE, type KeychainStore } from "../server/keychain";
import { DEFAULT_PORT, maxSocketPathBytes, readOrigin } from "../server/settings";
import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import {
  DEFAULT_PROFILE,
  keyFilePath,
  keysDir,
  profileDir,
  profilesDir,
  runDir,
  shortSocketPath,
  validateProfileName,
  type EnvMap,
} from "./paths";
import type { ReleaseChannel } from "./version";

export interface LocalProfileSettings {
  store: string;
  files: string;
  key_file: string;
  port: number;
  socket: string;
  logs: string;
  profile_name?: string;
  origin?: string;
  /** CL14: as `AVIOOS_SHUTDOWN_SECONDS`, where the profile says its own. */
  shutdown_seconds?: number;
  /** F10: as `AVIOOS_FLOW_SECONDS`, where the profile says its own. */
  flow_seconds?: number;
}

export interface RemoteProfileConfig {
  origin: string;
  ca_file?: string;
  /** Optional Host header override for `unix:` forwarded sockets (defaults to `localhost:4280`). */
  host?: string;
}

export interface LocalProfile {
  kind: "local";
  name: string;
  dir: string;
  settingsPath: string;
  settings: LocalProfileSettings;
  tokenPath: string;
  origin: string;
}

export interface RemoteProfile {
  kind: "remote";
  name: string;
  dir: string;
  configPath: string;
  config: RemoteProfileConfig;
  tokenPath: string;
  origin: string;
}

export type Profile = LocalProfile | RemoteProfile;

export interface ProfileEnv {
  env: EnvMap;
  platform: NodeJS.Platform;
  channel: ReleaseChannel;
  keychain?: KeychainStore;
  /** Optional port probe override for deterministic tests. */
  isPortFree?: (port: number) => Promise<boolean>;
}

/** Ensures a directory exists with 0700 mode owned by the current user, refusing symlinks. */
export function ensurePrivateDir(dir: string): void {
  const target = resolve(dir);
  let existed = false;
  try {
    const existing = lstatSync(target);
    existed = true;
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new CliError("settings.invalid", `${target} is not a real directory`, { exitCode: EXIT_FAIL });
    }
    if (process.getuid && existing.uid !== process.getuid()) {
      throw new CliError("settings.invalid", `${target} belongs to another user`, { exitCode: EXIT_FAIL });
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
  if (!existed) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError("settings.invalid", `${target} is not a real directory`, { exitCode: EXIT_FAIL });
  }
  if (process.getuid && st.uid !== process.getuid()) {
    throw new CliError("settings.invalid", `${target} belongs to another user`, { exitCode: EXIT_FAIL });
  }
  if ((st.mode & 0o077) !== 0) chmodSync(target, 0o700);
}

/** Atomically writes a file with 0600 permissions (no loose-mode overwrite window, never follows existing symlinks). */
export function writePrivateFile(path: string, content: string): void {
  const target = resolve(path);
  const parent = dirname(target);
  const parentStat = lstatSync(parent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new CliError("settings.invalid", `${parent} is not a real directory`, { exitCode: EXIT_FAIL });
  }
  if (process.getuid && parentStat.uid !== process.getuid()) {
    throw new CliError("settings.invalid", `${parent} belongs to another user`, { exitCode: EXIT_FAIL });
  }
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new CliError("settings.invalid", `${target} is not a regular file`, { exitCode: EXIT_FAIL });
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeSync(fd, content, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
}

/** Reads an owner-only regular file (refusing symlinks on parent or leaf, verifying owner and 0600-style mode). */
export function readOwnerOnlyFile(path: string, label: string): string | null {
  const target = resolve(path);
  let parentStat;
  try {
    parentStat = lstatSync(dirname(target));
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw new CliError("settings.invalid", `${label} parent cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new CliError("settings.invalid", `${label} parent is not a real directory`, { exitCode: EXIT_FAIL });
  }
  let leafStat;
  try {
    leafStat = lstatSync(target);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw new CliError("settings.invalid", `${label} cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new CliError("settings.invalid", `${label} is not a regular file`, { exitCode: EXIT_FAIL });
  }
  let fd: number;
  try {
    fd = openSync(target, "r");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw new CliError("settings.invalid", `${label} cannot be read`, { exitCode: EXIT_FAIL, cause: error });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== leafStat.dev || st.ino !== leafStat.ino) {
      throw new CliError("settings.invalid", `${label} is not a regular file`, { exitCode: EXIT_FAIL });
    }
    if (process.getuid && st.uid !== process.getuid()) {
      throw new CliError("settings.invalid", `${label} belongs to another user`, { exitCode: EXIT_FAIL });
    }
    if ((st.mode & 0o077) !== 0) {
      throw new CliError("settings.invalid", `${label} is readable or writable by others`, { exitCode: EXIT_FAIL });
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Reads a profile configuration file, verifying it is a regular file owned by this user and not writable by others (A47). */
function readOwnerWritableFile(path: string, label: string): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    throw new CliError("settings.invalid", `${label} cannot be read`, { exitCode: EXIT_FAIL, cause: error });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new CliError("settings.invalid", `${label} is not a file`, { exitCode: EXIT_FAIL });
    if (process.getuid && st.uid !== process.getuid()) {
      throw new CliError("settings.invalid", `${label} belongs to another user`, { exitCode: EXIT_FAIL });
    }
    if ((st.mode & 0o022) !== 0) {
      throw new CliError("settings.invalid", `${label} can be written by others than its owner`, { exitCode: EXIT_FAIL });
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Checks whether a TCP port is currently unbound on loopback. */
export async function probePortFree(port: number): Promise<boolean> {
  const checkHost = (host: string): Promise<boolean> =>
    new Promise(resolve => {
      const server = createServer();
      server.unref();
      server.once("error", (err: NodeJS.ErrnoException) => {
        if (host === "::1" && (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT")) resolve(true);
        else resolve(false);
      });
      server.listen({ port, host, exclusive: true }, () => {
        server.close(() => resolve(true));
      });
    });
  if (!(await checkHost("127.0.0.1"))) return false;
  return await checkHost("::1");
}

/** Collects all ports already reserved by existing local profiles. */
function reservedPorts(ctx: ProfileEnv): Set<number> {
  const used = new Set<number>();
  const base = profilesDir(ctx.env, ctx.platform);
  if (!existsSync(base)) return used;
  for (const name of readdirSync(base)) {
    if (!PROFILE_NAME_RE.test(name)) continue;
    const settingsPath = join(base, name, "settings.json");
    if (!existsSync(settingsPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { port?: unknown };
      if (typeof parsed.port === "number" && Number.isInteger(parsed.port)) used.add(parsed.port);
    } catch {
      // Ignore malformed unrelated entries.
    }
  }
  return used;
}

/** DI3: allocates the lowest port >= 4280 not named by another profile and not currently bound. */
export async function allocatePort(ctx: ProfileEnv): Promise<number> {
  const used = reservedPorts(ctx);
  const check = ctx.isPortFree ?? probePortFree;
  for (let port = DEFAULT_PORT; port <= 65535; port++) {
    if (used.has(port)) continue;
    if (await check(port)) return port;
  }
  throw new CliError("settings.invalid", "no free local port available from 4280", { exitCode: EXIT_FAIL });
}

/** DI3: determines whether a new local profile should store its key in macOS keychain or a 0600 file. */
export function usesKeychain(ctx: Pick<ProfileEnv, "platform" | "channel">): boolean {
  return ctx.platform === "darwin" && ctx.channel !== "dev";
}

/** Loads a profile by name, throwing `profile.not_found` if absent or `profile.invalid` if bad name. */
export function loadProfile(ctx: ProfileEnv, name: string): Profile {
  validateProfileName(name);
  const dir = profileDir(name, ctx.env, ctx.platform);
  if (!existsSync(dir)) {
    throw new CliError("profile.not_found", `profile ${JSON.stringify(name)} does not exist`, { exitCode: EXIT_FAIL });
  }
  const settingsPath = join(dir, "settings.json");
  const configPath = join(dir, "remote.json");
  const tokenPath = join(dir, "token");

  if (existsSync(settingsPath)) {
    let settings: LocalProfileSettings;
    try {
      settings = JSON.parse(readOwnerWritableFile(settingsPath, settingsPath)) as LocalProfileSettings;
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("settings.invalid", `${settingsPath} is not valid JSON`, { exitCode: EXIT_FAIL, cause: error });
    }
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
      throw new CliError("settings.invalid", `${settingsPath} is not a JSON object`, { exitCode: EXIT_FAIL });
    }
    const port = settings.port ?? DEFAULT_PORT;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new CliError("settings.invalid", `${settingsPath} has an invalid port`, { exitCode: EXIT_FAIL });
    }
    if (typeof settings.socket !== "string" || settings.socket === "" || !isAbsolute(settings.socket)) {
      throw new CliError("settings.invalid", `${settingsPath} must specify an absolute local Unix socket path`, { exitCode: EXIT_FAIL });
    }
    let origin: string;
    if (settings.origin !== undefined) {
      try {
        origin = readOrigin(settings.origin, "origin");
      } catch (error) {
        throw new CliError("settings.invalid", `${settingsPath} has an invalid origin`, { exitCode: EXIT_FAIL, cause: error });
      }
    } else {
      origin = `http://localhost:${port}`;
    }
    return { kind: "local", name, dir, settingsPath, settings: { ...settings, port }, tokenPath, origin };
  }

  if (existsSync(configPath)) {
    let config: RemoteProfileConfig;
    try {
      config = JSON.parse(readOwnerWritableFile(configPath, configPath)) as RemoteProfileConfig;
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("settings.invalid", `${configPath} is not valid JSON`, { exitCode: EXIT_FAIL, cause: error });
    }
    if (typeof config !== "object" || config === null || Array.isArray(config) || typeof config.origin !== "string") {
      throw new CliError("settings.invalid", `${configPath} is not a valid remote profile`, { exitCode: EXIT_FAIL });
    }
    const validatedOrigin = validateRemoteTarget(config.origin, ctx.platform);
    return { kind: "remote", name, dir, configPath, config: { ...config, origin: validatedOrigin }, tokenPath, origin: validatedOrigin };
  }

  throw new CliError("profile.not_found", `profile ${JSON.stringify(name)} has no settings.json or remote.json`, { exitCode: EXIT_FAIL });
}

/**
 * DI3: resolves the target profile from `--profile` or `AVIOOS_PROFILE` (default `"default"`).
 * When `createDefault` is true and the resolved name is `"default"` and does not exist yet, creates it automatically.
 */
export async function resolveProfile(
  ctx: ProfileEnv,
  requested: string | undefined,
  options: { createDefault?: boolean } = {},
): Promise<Profile> {
  const fromEnv = ctx.env.AVIOOS_PROFILE?.trim();
  const name = requested ?? (fromEnv !== undefined && fromEnv !== "" ? fromEnv : DEFAULT_PROFILE);
  validateProfileName(name);
  const dir = profileDir(name, ctx.env, ctx.platform);
  if (!existsSync(dir)) {
    if (options.createDefault && name === DEFAULT_PROFILE) {
      return await createLocalProfile(ctx, DEFAULT_PROFILE);
    }
    throw new CliError("profile.not_found", `profile ${JSON.stringify(name)} does not exist`, { exitCode: EXIT_FAIL });
  }
  return loadProfile(ctx, name);
}

/** DI3, DI8: creates a new local profile with its own 0700 folder, port, logs dir, socket path, and separated key place. */
export async function createLocalProfile(ctx: ProfileEnv, name: string): Promise<LocalProfile> {
  validateProfileName(name);
  const dir = profileDir(name, ctx.env, ctx.platform);
  if (existsSync(dir)) {
    throw new CliError("profile.exists", `profile ${JSON.stringify(name)} already exists`, { exitCode: EXIT_FAIL });
  }

  // DI8 (#125): keep `<profile>/avioos.sock` by default; if that exceeds the platform Unix socket
  // path limit (`sun_path`), fall back to `<dataDir>/run/<hash12>.sock` inside the same 0700 data
  // folder; if even the short path exceeds the limit, fail BEFORE creating any folder or key.
  const maxBytes = maxSocketPathBytes(ctx.platform);
  const primarySocket = resolve(join(dir, "avioos.sock"));
  let socketPath: string;
  let usesRunDir = false;
  if (Buffer.byteLength(primarySocket, "utf8") <= maxBytes) {
    socketPath = primarySocket;
  } else {
    const fallbackSocket = resolve(shortSocketPath(name, ctx.env, ctx.platform));
    if (Buffer.byteLength(fallbackSocket, "utf8") <= maxBytes) {
      socketPath = fallbackSocket;
      usesRunDir = true;
    } else {
      throw new CliError(
        "settings.invalid",
        `socket path ${primarySocket} exceeds Unix socket path limit of ${maxBytes} bytes`,
        { exitCode: EXIT_FAIL },
      );
    }
  }

  const baseData = dirname(profilesDir(ctx.env, ctx.platform));
  ensurePrivateDir(baseData);
  ensurePrivateDir(profilesDir(ctx.env, ctx.platform));
  if (usesRunDir) {
    ensurePrivateDir(runDir(ctx.env, ctx.platform));
  }

  const port = await allocatePort(ctx);
  ensurePrivateDir(dir);
  const logs = join(dir, "logs");
  ensurePrivateDir(logs);

  let keyLocation: string;
  if (usesKeychain(ctx)) {
    keyLocation = `keychain:${name}`;
  } else {
    ensurePrivateDir(dirname(keysDir(ctx.env)));
    ensurePrivateDir(keysDir(ctx.env));
    keyLocation = keyFilePath(name, ctx.env);
  }

  const settings: LocalProfileSettings = {
    store: join(dir, "atom.db"),
    files: join(dir, "files"),
    key_file: keyLocation,
    port,
    socket: socketPath,
    logs,
    profile_name: name,
  };
  const settingsPath = join(dir, "settings.json");
  writePrivateFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

  return {
    kind: "local",
    name,
    dir,
    settingsPath,
    settings,
    tokenPath: join(dir, "token"),
    origin: `http://localhost:${port}`,
  };
}

/**
 * DI4: validates a remote profile target — either an HTTPS origin (no path/user/query; `http:` refused as `remote.insecure`)
 * or `unix:<absolute-path>` whose folder is owned by the user and not writable by others.
 */
export function validateRemoteTarget(target: string, platform: NodeJS.Platform = process.platform): string {
  if (target.startsWith("unix:")) {
    const sockPath = target.slice("unix:".length);
    if (sockPath === "" || sockPath.includes("\0") || !isAbsolute(sockPath)) {
      throw new CliError("input.invalid", "unix: remote must specify an absolute socket path", { exitCode: EXIT_USAGE });
    }
    const resolved = resolve(sockPath);
    const maxBytes = maxSocketPathBytes(platform);
    if (Buffer.byteLength(resolved, "utf8") > maxBytes) {
      throw new CliError("remote.insecure", `socket path exceeds Unix limit of ${maxBytes} bytes`, { exitCode: EXIT_FAIL });
    }
    const parent = dirname(resolved);
    let dirStat;
    try {
      dirStat = statSync(parent);
    } catch {
      throw new CliError("remote.insecure", `socket folder ${parent} does not exist`, { exitCode: EXIT_FAIL });
    }
    if (!dirStat.isDirectory()) throw new CliError("remote.insecure", `${parent} is not a folder`, { exitCode: EXIT_FAIL });
    if (process.getuid && dirStat.uid !== process.getuid()) {
      throw new CliError("remote.insecure", `socket folder ${parent} belongs to another user`, { exitCode: EXIT_FAIL });
    }
    if ((dirStat.mode & 0o022) !== 0) {
      throw new CliError("remote.insecure", `socket folder ${parent} is writable by others`, { exitCode: EXIT_FAIL });
    }
    try {
      const st = lstatSync(resolved);
      if (st.isSymbolicLink() || !st.isSocket()) throw new CliError("remote.insecure", `${resolved} is not a socket`, { exitCode: EXIT_FAIL });
      if (process.getuid && st.uid !== process.getuid()) {
        throw new CliError("remote.insecure", `socket ${resolved} belongs to another user`, { exitCode: EXIT_FAIL });
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      if ((error as { code?: unknown }).code !== "ENOENT") {
        throw new CliError("remote.insecure", `${resolved} cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
      }
    }
    return `unix:${resolved}`;
  }

  let parsedOrigin: string;
  try {
    parsedOrigin = readOrigin(target, "origin");
  } catch (error) {
    if (error instanceof AtomError) {
      throw new CliError("input.invalid", error.about ?? "invalid origin", { exitCode: EXIT_USAGE, cause: error });
    }
    throw error;
  }
  if (!parsedOrigin.startsWith("https://")) {
    throw new CliError("remote.insecure", "remote profiles require https:// (or unix:<path> for a forwarded tunnel)", { exitCode: EXIT_FAIL });
  }
  return parsedOrigin;
}

/** DI4: adds a remote profile (origin + 0600 token + optional CA file). */
export function addRemoteProfile(
  ctx: ProfileEnv,
  name: string,
  target: string,
  token: string,
  caFile?: string,
): RemoteProfile {
  validateProfileName(name);
  const origin = validateRemoteTarget(target, ctx.platform);

  const trimmedToken = token.trim();
  if (trimmedToken === "" || /[\r\n\0]/.test(trimmedToken)) {
    throw new CliError("input.invalid", "token must be a single non-empty line", { exitCode: EXIT_USAGE });
  }

  let resolvedCa: string | undefined;
  if (caFile !== undefined) {
    if (caFile === "" || caFile.includes("\0")) {
      throw new CliError("input.invalid", "ca-file is not a valid path", { exitCode: EXIT_USAGE });
    }
    resolvedCa = resolve(caFile);
    let st;
    try {
      st = statSync(resolvedCa);
    } catch {
      throw new CliError("input.invalid", `CA file ${resolvedCa} does not exist`, { exitCode: EXIT_USAGE });
    }
    if (!st.isFile()) throw new CliError("input.invalid", `CA file ${resolvedCa} is not a file`, { exitCode: EXIT_USAGE });
  }

  const baseData = dirname(profilesDir(ctx.env, ctx.platform));
  ensurePrivateDir(baseData);
  ensurePrivateDir(profilesDir(ctx.env, ctx.platform));
  const dir = profileDir(name, ctx.env, ctx.platform);
  if (existsSync(dir)) {
    throw new CliError("profile.exists", `profile ${JSON.stringify(name)} already exists`, { exitCode: EXIT_FAIL });
  }
  ensurePrivateDir(dir);

  const config: RemoteProfileConfig = {
    origin,
    ...(resolvedCa !== undefined ? { ca_file: resolvedCa } : {}),
  };
  const configPath = join(dir, "remote.json");
  const tokenPath = join(dir, "token");
  writePrivateFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  writePrivateFile(tokenPath, `${trimmedToken}\n`);

  return { kind: "remote", name, dir, configPath, config, tokenPath, origin };
}

/** DI3, DI8: reads the stored bearer token for a profile (0600 check), or throws `token.missing`. */
export function readProfileToken(profile: Profile): string {
  const raw = readOwnerOnlyFile(profile.tokenPath, "profile token");
  if (raw === null || raw.trim() === "") {
    throw new CliError("token.missing", `no token stored for profile ${JSON.stringify(profile.name)}; run avioos login`, { exitCode: EXIT_FAIL });
  }
  return raw.trim();
}

/** DI8: writes a profile's bearer token with 0600 permissions. */
export function writeProfileToken(profile: Profile, token: string): void {
  writePrivateFile(profile.tokenPath, `${token.trim()}\n`);
}

/** Lists all profiles in `<profilesDir>`, `default` first then alphabetical. */
export function listProfiles(ctx: ProfileEnv): Profile[] {
  const base = profilesDir(ctx.env, ctx.platform);
  if (!existsSync(base)) return [];
  const names = readdirSync(base)
    .filter(name => PROFILE_NAME_RE.test(name))
    .sort((a, b) => (a === DEFAULT_PROFILE ? -1 : b === DEFAULT_PROFILE ? 1 : a.localeCompare(b)));
  const out: Profile[] = [];
  for (const name of names) {
    try {
      out.push(loadProfile(ctx, name));
    } catch {
      // Skip incomplete directories.
    }
  }
  return out;
}

/** Safely deletes a directory tree without following symlinks, verifying both `expectedParent` and its parent are real directories. */
export function removeDirNoFollow(dir: string, expectedParent: string): void {
  const resolvedParent = resolve(expectedParent);
  const resolvedGrandParent = dirname(resolvedParent);
  const resolvedDir = resolve(dir);
  if (dirname(resolvedDir) !== resolvedParent) {
    throw new CliError("settings.invalid", `refusing to remove path outside ${resolvedParent}`, { exitCode: EXIT_FAIL });
  }
  for (const ancestor of [resolvedGrandParent, resolvedParent]) {
    let ancStat;
    try {
      ancStat = lstatSync(ancestor);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return;
      throw error;
    }
    if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
      throw new CliError("settings.invalid", `refusing to remove through non-directory parent ${ancestor}`, { exitCode: EXIT_FAIL });
    }
    if (process.getuid && ancStat.uid !== process.getuid()) {
      throw new CliError("settings.invalid", `refusing to remove inside directory owned by another user: ${ancestor}`, { exitCode: EXIT_FAIL });
    }
  }
  let st;
  try {
    st = lstatSync(resolvedDir);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return;
    throw error;
  }
  if (st.isSymbolicLink()) {
    // Never follow symlinks when deleting data (DI13).
    rmSync(resolvedDir, { force: true });
    return;
  }
  rmSync(resolvedDir, { recursive: true, force: true });
}

/** DI3: removes only this local profile's own key from keychain or `$XDG_CONFIG_HOME/avioos/keys/` (never another profile's key or symlinks). Returns true if removed. */
export function removeLocalProfileKey(ctx: ProfileEnv, profile: LocalProfile): boolean {
  const keyLoc = profile.settings.key_file;
  if (typeof keyLoc !== "string" || keyLoc === "") return false;
  if (keyLoc.startsWith("keychain:")) {
    const account = keyLoc.slice("keychain:".length);
    // DI3: removing one profile never removes another profile's key.
    if (account !== profile.name) return false;
    if (ctx.keychain !== undefined) {
      ctx.keychain.remove(account);
      return true;
    }
    if (ctx.platform === "darwin") {
      macKeychain().remove(account);
      return true;
    }
    return false;
  }
  // Only delete this profile's own key file inside our managed keys dir (never follow symlinks on configDir, keysDir, or leaf).
  const managedKeys = resolve(keysDir(ctx.env));
  const managedConfig = dirname(managedKeys);
  const expectedKey = resolve(keyFilePath(profile.name, ctx.env));
  const resolvedKey = resolve(keyLoc);
  if (resolvedKey !== expectedKey) return false;
  try {
    for (const anc of [managedConfig, managedKeys]) {
      const ancStat = lstatSync(anc);
      if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) return false;
      if (process.getuid && ancStat.uid !== process.getuid()) return false;
    }
    const st = lstatSync(resolvedKey);
    if (st.isFile() && !st.isSymbolicLink()) {
      rmSync(resolvedKey, { force: true });
      return true;
    }
  } catch {
    // Already gone.
  }
  return false;
}

/**
 * DI8, DI13: removes only this profile's own managed fallback socket inside `<dataDir>/run/`
 * (never following symlinks, never removing another profile's socket or custom socket paths),
 * and removes `<dataDir>/run/` if empty. Returns true if the socket file was removed.
 */
export function removeLocalProfileSocket(ctx: ProfileEnv, profile: LocalProfile): boolean {
  const sockLoc = profile.settings.socket;
  if (typeof sockLoc !== "string" || sockLoc === "") return false;
  const managedRun = resolve(runDir(ctx.env, ctx.platform));
  const managedData = dirname(managedRun);
  const expectedSock = resolve(shortSocketPath(profile.name, ctx.env, ctx.platform));
  const resolvedSock = resolve(sockLoc);
  if (resolvedSock !== expectedSock) return false;
  let removed = false;
  try {
    for (const anc of [managedData, managedRun]) {
      const ancStat = lstatSync(anc);
      if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) return false;
      if (process.getuid && ancStat.uid !== process.getuid()) return false;
    }
    const st = lstatSync(resolvedSock);
    if (st.isSocket() && !st.isSymbolicLink() && (!process.getuid || st.uid === process.getuid())) {
      rmSync(resolvedSock, { force: true });
      removed = true;
    }
  } catch {
    // Already absent.
  }
  try {
    const runStat = lstatSync(managedRun);
    if (!runStat.isSymbolicLink() && runStat.isDirectory() && (!process.getuid || runStat.uid === process.getuid())) {
      if (readdirSync(managedRun).length === 0) {
        rmdirSync(managedRun);
      }
    }
  } catch {
    // Absent or non-empty.
  }
  return removed;
}

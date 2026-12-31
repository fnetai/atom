// DI3, DI5: platform-specific paths for avioos data, profiles, keys, and service units.
// All functions take `(env, platform)` so tests strictly use temporary homes and never touch the host user's files.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { PROFILE_NAME_RE } from "../server/keychain";
import { CliError, EXIT_FAIL } from "./errors";

export type EnvMap = Record<string, string | undefined>;

export const DEFAULT_PROFILE = "default";

/** DI3: validates a profile name (`^[a-z][a-z0-9-]{0,31}$`). */
export function validateProfileName(name: string): string {
  if (!PROFILE_NAME_RE.test(name)) {
    throw new CliError("profile.invalid", `profile name ${JSON.stringify(name)} must match ^[a-z][a-z0-9-]{0,31}$`, { exitCode: EXIT_FAIL });
  }
  return name;
}

export function homeOf(env: EnvMap = process.env): string {
  const fromEnv = env.HOME;
  if (fromEnv !== undefined && fromEnv !== "" && isAbsolute(fromEnv)) return resolve(fromEnv);
  return homedir();
}

/**
 * DI3: data folder holding `profiles/`:
 * - macOS: `~/Library/Application Support/avioos`
 * - Linux: `$XDG_DATA_HOME/avioos` (only when `XDG_DATA_HOME` is absolute), else `~/.local/share/avioos`
 */
export function dataDir(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = homeOf(env);
  if (platform === "darwin") return join(home, "Library", "Application Support", "avioos");
  const xdg = env.XDG_DATA_HOME;
  if (xdg !== undefined && xdg !== "" && isAbsolute(xdg)) return join(resolve(xdg), "avioos");
  return join(home, ".local", "share", "avioos");
}

/**
 * DI3: config folder holding `keys/` on Linux and for dev programs on macOS:
 * `$XDG_CONFIG_HOME/avioos` (when absolute), else `~/.config/avioos`.
 */
export function configDir(env: EnvMap = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg !== "" && isAbsolute(xdg)) return join(resolve(xdg), "avioos");
  return join(homeOf(env), ".config", "avioos");
}

export function profilesDir(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir(env, platform), "profiles");
}

export function profileDir(name: string, env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(profilesDir(env, platform), validateProfileName(name));
}

/** Owner-only native vector-scan cache folder (`<dataDir>/native`). */
export function nativeDir(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir(env, platform), "native");
}

/** DI8: owner-only short socket folder (`<dataDir>/run`) used when `<profile>/avioos.sock` exceeds `sun_path`. */
export function runDir(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir(env, platform), "run");
}

/** DI8: deterministic short socket path (`<dataDir>/run/<sha256(name).slice(0,12)>.sock`) when `<profile>/avioos.sock` overflows `sun_path`. */
export function shortSocketPath(name: string, env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  const valid = validateProfileName(name);
  const hash = createHash("sha256").update(valid).digest("hex").slice(0, 12);
  return join(runDir(env, platform), `${hash}.sock`);
}

/** DI3: `$XDG_CONFIG_HOME/avioos/keys` (or `~/.config/avioos/keys`). */
export function keysDir(env: EnvMap = process.env): string {
  return join(configDir(env), "keys");
}

export function keyFilePath(name: string, env: EnvMap = process.env): string {
  return join(keysDir(env), `${validateProfileName(name)}.key`);
}

/** DI5: macOS LaunchAgents folder (`~/Library/LaunchAgents`). */
export function launchAgentsDir(env: EnvMap = process.env): string {
  return join(homeOf(env), "Library", "LaunchAgents");
}

/** DI5: macOS launchd agent label (`com.avioos.<profile>`). */
export function launchdLabel(name: string): string {
  return `com.avioos.${validateProfileName(name)}`;
}

export function launchdPlistPath(name: string, env: EnvMap = process.env): string {
  return join(launchAgentsDir(env), `${launchdLabel(name)}.plist`);
}

/** DI5: Linux systemd user unit folder (`$XDG_CONFIG_HOME/systemd/user` or `~/.config/systemd/user`). */
export function systemdUserDir(env: EnvMap = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg !== "" && isAbsolute(xdg)) return join(resolve(xdg), "systemd", "user");
  return join(homeOf(env), ".config", "systemd", "user");
}

/** DI5: Linux systemd user unit name (`avioos@<profile>.service`). */
export function systemdUnitName(name: string): string {
  return `avioos@${validateProfileName(name)}.service`;
}

export function systemdUnitPath(name: string, env: EnvMap = process.env): string {
  return join(systemdUserDir(env), systemdUnitName(name));
}

/** DI9: installation-wide channel file (`<dataDir>/channel`). */
export function channelFilePath(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir(env, platform), "channel");
}

/** DI9: installation-wide update-check toggle (`<dataDir>/updates`, `"on"` or `"off"`). */
export function updatesFilePath(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir(env, platform), "updates");
}

/** DI9: installation-wide update feed URL override (`<dataDir>/feed`). */
export function feedFilePath(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir(env, platform), "feed");
}

/** DI9: installation-wide daily update cache (`<dataDir>/update-cache.json`). */
export function updateCachePath(env: EnvMap = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(dataDir(env, platform), "update-cache.json");
}

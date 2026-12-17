// DI13: clean uninstall (`avioos uninstall [--remove-data]`).
// - Stops and removes every local profile's user service.
// - Removes `avioos` and `avioos.previous` (unless Homebrew-installed, in which case it leaves the
//   binary to `brew uninstall` and says so).
// - Keeps every profile's folder and key unless `--remove-data` is confirmed (`remove`, or `--yes`
//   with `--json`). Never follows symlinks and never deletes any file outside `<dataDir>` or `<keysDir>`.

import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  channelFilePath,
  dataDir,
  feedFilePath,
  keysDir,
  profilesDir,
  runDir,
  updateCachePath,
  updatesFilePath,
  type EnvMap,
} from "./paths";
import {
  listProfiles,
  removeDirNoFollow,
  removeLocalProfileKey,
  removeLocalProfileSocket,
  type ProfileEnv,
} from "./profiles";
import { stopService, type ServiceContext } from "./service";
import { isHomebrewPath } from "./update";

export interface UninstallContext {
  env: EnvMap;
  platform: NodeJS.Platform;
  execPath: string;
  serviceCtx: ServiceContext;
  profileEnv: ProfileEnv;
  removeData: boolean;
  /** Optional override for Homebrew detection in tests. */
  isHomebrew?: boolean;
}

export interface UninstallOutcome {
  removed: string[];
  kept: string[];
  homebrew: boolean;
}

function isInside(child: string, parent: string): boolean {
  const relParent = resolve(parent);
  const relChild = resolve(child);
  return relChild === relParent || relChild.startsWith(`${relParent}/`);
}

function isRealOwnedDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.getuid && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function removeRegularFileNoFollow(filePath: string): boolean {
  try {
    if (!isRealOwnedDir(dirname(filePath))) return false;
    const st = lstatSync(filePath);
    if (st.isFile() && !st.isSymbolicLink()) {
      rmSync(filePath, { force: true });
      return true;
    }
  } catch {
    // Already absent.
  }
  return false;
}

function removeDirIfEmptyNoFollow(dir: string): boolean {
  try {
    if (!isRealOwnedDir(dir)) return false;
    if (readdirSync(dir).length === 0) {
      rmdirSync(dir);
      return true;
    }
  } catch {
    // Absent or non-empty.
  }
  return false;
}

/** DI13: executes uninstall cleanly, returning every removed and kept path. */
export function performUninstall(ctx: UninstallContext): UninstallOutcome {
  const removed: string[] = [];
  const kept: string[] = [];
  const homebrew = ctx.isHomebrew ?? isHomebrewPath(ctx.execPath, ctx.env);

  const baseData = resolve(dataDir(ctx.env, ctx.platform));
  const baseProfiles = resolve(profilesDir(ctx.env, ctx.platform));
  const baseKeys = resolve(keysDir(ctx.env));
  const baseConfig = dirname(baseKeys);
  const safeDataRoot = isRealOwnedDir(baseData);
  const safeProfilesRoot = safeDataRoot && isRealOwnedDir(baseProfiles);
  const safeKeysRoot = isRealOwnedDir(baseConfig) && isRealOwnedDir(baseKeys);

  // DI13: never traverse into a symlinked data or profiles root.
  const profiles = safeProfilesRoot ? listProfiles(ctx.profileEnv) : [];

  // 1. Stop and remove the service of every local profile.
  for (const profile of profiles) {
    if (profile.kind === "local") {
      const stopped = stopService(ctx.serviceCtx, profile);
      if (stopped.removedUnit) removed.push(stopped.unit);
    }
  }

  // 2. Remove or keep profile folders, keys, and installation state.
  if (ctx.removeData) {
    for (const profile of profiles) {
      if (profile.kind === "local") {
        // DI13: any store, files, or logs path outside the profile's own folder is reported in `kept`, NEVER removed.
        if (typeof profile.settings.store === "string" && profile.settings.store !== ":memory:" && !isInside(profile.settings.store, profile.dir)) {
          kept.push(profile.settings.store);
        }
        if (typeof profile.settings.files === "string" && profile.settings.files !== "" && !isInside(profile.settings.files, profile.dir)) {
          kept.push(profile.settings.files);
        }
        if (typeof profile.settings.logs === "string" && profile.settings.logs !== "" && !isInside(profile.settings.logs, profile.dir)) {
          kept.push(profile.settings.logs);
        }
        // Remove key (only its own keychain entry or its own key inside real `<keysDir>`).
        const keyLoc = profile.settings.key_file;
        if (typeof keyLoc === "string" && keyLoc !== "") {
          const canRemove = keyLoc.startsWith("keychain:") || (safeKeysRoot && isInside(keyLoc, baseKeys));
          if (canRemove && removeLocalProfileKey(ctx.profileEnv, profile)) {
            removed.push(keyLoc);
          } else {
            kept.push(keyLoc);
          }
        }
        if (removeLocalProfileSocket(ctx.profileEnv, profile)) {
          removed.push(profile.settings.socket);
        }
      }
      removeDirNoFollow(profile.dir, baseProfiles);
      removed.push(profile.dir);
    }

    // Remove installation metadata files beside `profiles/` (only inside a real owned `baseData`).
    if (safeDataRoot) {
      for (const metaPath of [
        channelFilePath(ctx.env, ctx.platform),
        updatesFilePath(ctx.env, ctx.platform),
        feedFilePath(ctx.env, ctx.platform),
        updateCachePath(ctx.env, ctx.platform),
      ]) {
        if (removeRegularFileNoFollow(metaPath)) removed.push(metaPath);
      }
      removeDirIfEmptyNoFollow(runDir(ctx.env, ctx.platform));
      removeDirIfEmptyNoFollow(baseProfiles);
      removeDirIfEmptyNoFollow(baseData);
    }
    if (safeKeysRoot) {
      removeDirIfEmptyNoFollow(baseKeys);
      removeDirIfEmptyNoFollow(baseConfig);
    }
  } else {
    for (const profile of profiles) {
      kept.push(profile.dir);
      if (profile.kind === "local" && typeof profile.settings.key_file === "string" && profile.settings.key_file !== "") {
        kept.push(profile.settings.key_file);
      }
    }
    if (profiles.length === 0 && existsSync(baseData)) kept.push(baseData);
  }

  // 3. Remove `avioos` and `avioos.previous` (unless Homebrew-installed).
  const prevPath = join(dirname(ctx.execPath), "avioos.previous");
  if (homebrew) {
    kept.push(ctx.execPath);
  } else {
    if (removeRegularFileNoFollow(prevPath)) removed.push(prevPath);
    if (removeRegularFileNoFollow(ctx.execPath)) removed.push(ctx.execPath);
  }

  return { removed, kept, homebrew };
}

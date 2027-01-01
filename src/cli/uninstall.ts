// DI13: clean uninstall (`avioos uninstall [--remove-data]`).
// - Stops and removes every local profile's user service.
// - Removes `avioos` and `avioos.previous` (unless Homebrew-installed, in which case it leaves the
//   binary to `brew uninstall` and says so).
// - Keeps every profile's folder and key unless `--remove-data` is confirmed (`remove`, or `--yes`
//   with `--json`). Never follows symlinks and never deletes any file outside `<dataDir>` or `<keysDir>`.

import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  bundlePathFromExec,
  clearMacNotificationsOnUninstall,
  resolveMacBundle,
  resolveStableLaunchdExecPath,
  unregisterBundleWithLaunchServices,
} from "./bundle";
import {
  channelFilePath,
  dataDir,
  feedFilePath,
  homeOf,
  keysDir,
  nativeDir,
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
import { stopService, sweepStoppedProfileCrashLeftovers, type ServiceContext } from "./service";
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
  /** DI13, DI15: program path retained because Homebrew owns it (still included in `kept` for JSON). */
  homebrewProgram?: string;
}

const LEGACY_NATIVE_SO_RE = /^[0-9a-f]{64}\.so$/;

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

/**
 * DI13, DI15: unlinks `linkPath` ONLY if its parent is a real user-owned directory, `linkPath` is a
 * symlink, and BOTH its lexical target and `realpathSync` target equal `expectedBinaryPath`.
 * Must run BEFORE deleting the bundle so `realpathSync` can resolve the target.
 */
function removeMatchingBundleSymlink(linkPath: string, expectedBinaryPath: string): boolean {
  try {
    const parent = dirname(linkPath);
    if (!isRealOwnedDir(parent)) return false;
    const st = lstatSync(linkPath);
    if (!st.isSymbolicLink()) return false;
    const lexicalTarget = resolve(parent, readlinkSync(linkPath));
    const realTarget = realpathSync(linkPath);
    if (lexicalTarget !== expectedBinaryPath || realTarget !== expectedBinaryPath) return false;
    unlinkSync(linkPath);
    return true;
  } catch {
    return false;
  }
}

/** DI13, DI15, PT12: executes uninstall cleanly, sweeping crash leftovers before `--remove-data` removal. */
export async function performUninstall(ctx: UninstallContext): Promise<UninstallOutcome> {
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

  // 1. Stop and remove the service of every local profile, then sweep PT12 crash leftovers before `--remove-data`.
  for (const profile of profiles) {
    if (profile.kind === "local") {
      const stopped = stopService(ctx.serviceCtx, profile);
      if (stopped.removedUnit) removed.push(stopped.unit);
      await sweepStoppedProfileCrashLeftovers(ctx.serviceCtx, profile);
    }
  }

  // 1b. Always remove the extracted native vector-scan cache (`<dataDir>/native`), even without `--remove-data` (DI13).
  if (safeDataRoot) {
    const natDir = nativeDir(ctx.env, ctx.platform);
    if (isRealOwnedDir(natDir)) {
      removeDirNoFollow(natDir, baseData);
      removed.push(natDir);
    }
  }
  // Also remove any `<sha256>.so` copy an earlier beta unpacked inside a local profile's `native/`
  // folder, and drop that `native/` folder only if it is then empty (never touching anything else).
  if (safeProfilesRoot) {
    for (const profile of profiles) {
      if (profile.kind !== "local" || !isInside(profile.dir, baseProfiles) || !isRealOwnedDir(profile.dir)) continue;
      const legacyNatDir = join(profile.dir, "native");
      if (!isRealOwnedDir(legacyNatDir)) continue;
      let entries: string[];
      try {
        entries = readdirSync(legacyNatDir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!LEGACY_NATIVE_SO_RE.test(entry)) continue;
        const filePath = join(legacyNatDir, entry);
        if (removeRegularFileNoFollow(filePath)) removed.push(filePath);
      }
      if (removeDirIfEmptyNoFollow(legacyNatDir)) removed.push(legacyNatDir);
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
    if (profiles.length === 0) {
      if (safeDataRoot) removeDirIfEmptyNoFollow(baseData);
      if (existsSync(baseData)) kept.push(baseData);
    }
  }

  // 3. Remove `avioos` and its previous version (bundle on macOS, flat binary on Linux; unless Homebrew-installed).
  const macBundle = ctx.platform === "darwin" ? resolveMacBundle(ctx.execPath) : null;
  if (macBundle !== null && isRealOwnedDir(macBundle.bundlePath)) {
    // AG15, DI13: clear any delivered macOS notifications while the helper bundle is still intact.
    clearMacNotificationsOnUninstall(macBundle.bundlePath, ctx.serviceCtx.runner);
  }
  let homebrewProgram: string | undefined;
  if (homebrew) {
    if (macBundle !== null && isRealOwnedDir(macBundle.bundlePath)) {
      // #226, DI13, DI15: Homebrew formulae have no uninstall hook to invoke `lsregister -u`, so
      // unregister both the stable `opt/avioos/avioos.app` path (if mapped) and the Cellar bundle
      // (plus nested `avioos-notify.app`) before the user runs `brew uninstall avioos`.
      const stableBundle = bundlePathFromExec(resolveStableLaunchdExecPath(ctx.execPath));
      if (stableBundle !== null && stableBundle !== macBundle.bundlePath) {
        unregisterBundleWithLaunchServices(stableBundle, ctx.serviceCtx.runner);
      }
      unregisterBundleWithLaunchServices(macBundle.bundlePath, ctx.serviceCtx.runner);
    }
    homebrewProgram = macBundle !== null ? macBundle.bundlePath : ctx.execPath;
    kept.push(homebrewProgram);
  } else if (macBundle !== null) {
    // DI15: validate and unlink matching CLI symlinks BEFORE deleting `avioos.app`.
    const installDirEnv = ctx.env.AVIOOS_INSTALL_DIR?.trim();
    const defaultInstallDir =
      installDirEnv && isAbsolute(installDirEnv) ? resolve(installDirEnv) : join(homeOf(ctx.env), ".local", "bin");
    const linkCandidates = new Set<string>([join(defaultInstallDir, "avioos"), resolve(ctx.execPath)]);
    for (const candidate of linkCandidates) {
      if (removeMatchingBundleSymlink(candidate, macBundle.binaryPath)) {
        removed.push(candidate);
      }
    }
    // Remove any legacy pre-bundle `~/.local/bin/avioos.previous` regular file (never following symlinks).
    const legacyPrev = join(defaultInstallDir, "avioos.previous");
    if (removeRegularFileNoFollow(legacyPrev)) removed.push(legacyPrev);

    if (isRealOwnedDir(macBundle.bundleDir)) {
      if (isRealOwnedDir(macBundle.prevBundlePath)) {
        removeDirNoFollow(macBundle.prevBundlePath, macBundle.bundleDir);
        removed.push(macBundle.prevBundlePath);
      }
      if (isRealOwnedDir(macBundle.bundlePath)) {
        unregisterBundleWithLaunchServices(macBundle.bundlePath, ctx.serviceCtx.runner);
        removeDirNoFollow(macBundle.bundlePath, macBundle.bundleDir);
        removed.push(macBundle.bundlePath);
      }
    }
  } else {
    const prevPath = join(dirname(ctx.execPath), "avioos.previous");
    if (removeRegularFileNoFollow(prevPath)) removed.push(prevPath);
    if (removeRegularFileNoFollow(ctx.execPath)) removed.push(ctx.execPath);
  }

  return { removed, kept, homebrew, ...(homebrewProgram ? { homebrewProgram } : {}) };
}

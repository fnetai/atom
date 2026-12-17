// DI9: installation-wide update preferences (`channel`, `updates`, `feed`) and daily verified
// update-check cache (`update-cache.json`) shared across all local profiles.
//
// Security invariant (DI9): every profile that reads `update-cache.json` re-verifies the raw
// `release.json` + `release.json.sig` (and `fresh.json` + `fresh.json.sig`) against its own
// built-in trust roots — cached bytes are never trusted without re-verification.

import { checkMinOsForTarget } from "../server/system";
import { CliError, EXIT_FAIL } from "./errors";
import { trustRootsForChannel, type TrustRoots } from "./keys";
import { channelFilePath, dataDir, feedFilePath, updateCachePath, updatesFilePath, type EnvMap } from "./paths";
import { ensurePrivateDir, readOwnerOnlyFile, writePrivateFile } from "./profiles";
import {
  compareVersions,
  fetchBoundedHttps,
  isStrictHttpsUrl,
  MAX_FRESH_JSON_BYTES,
  MAX_RELEASE_JSON_BYTES,
  MAX_SIG_BYTES,
  verifyRelease,
  type ReleaseTarget,
  type VerifiedRelease,
} from "./release";
import type { ReleaseChannel } from "./version";

/** DI6, DI9: default public GitHub Releases download base URL. */
export const DEFAULT_FEED_URL = "https://github.com/fnetai/atom/releases/download";

/** DI9: interval between remote update checks for the whole installation (once per 24 hours). */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 3600_000;

export interface UpdateCacheFile {
  checked_at: string;
  channel: ReleaseChannel;
  feed: string;
  release_raw: string;
  release_sig: string;
  fresh_raw?: string;
  fresh_sig?: string;
}

export interface UpdateAvailable {
  version: string;
  channel: ReleaseChannel;
  changes: string;
}

export type UpdateNotice = "release.expired" | "system.too_old";

export interface UpdateCheckResult {
  available: UpdateAvailable | null;
  verified: VerifiedRelease | null;
  checkedAt: string | null;
  fromCache: boolean;
  notice?: UpdateNotice;
  message?: string;
}

export interface UpdateCheckContext {
  env: EnvMap;
  platform: NodeJS.Platform;
  arch?: string;
  target?: ReleaseTarget;
  /** Optional OS version override (e.g. `"15.4"` or `"27.3"`) for deterministic tests. */
  osVersion?: string;
  /** Optional Darwin kernel release override for deterministic tests. */
  kernel?: string;
  /** Optional `SystemVersion.plist` path override for deterministic tests. */
  plistPath?: string;
  currentVersion: string;
  binaryChannel: ReleaseChannel;
  /** DI9: per-Atom start setting `AVIOOS_UPDATES` (default true). */
  settingEnabled?: boolean;
  /** Optional trust roots override for deterministic tests. */
  roots?: TrustRoots;
  /** Optional clock override. */
  now?: () => Date;
  /** Optional custom CA PEM for local HTTPS test fixtures. */
  ca?: string;
  /** Optional custom fetcher for unit tests. */
  fetchBytes?: (url: string, maxBytes: number) => Promise<Uint8Array>;
  /** Force a fresh network check regardless of cache age (used by `avioos update`). */
  force?: boolean;
}

/** Reads the installation's effective channel (always `"dev"` for a `dev` binary). */
export function readInstallChannel(env: EnvMap, platform: NodeJS.Platform, binaryChannel: ReleaseChannel): ReleaseChannel {
  if (binaryChannel === "dev") return "dev";
  try {
    const stored = readOwnerOnlyFile(channelFilePath(env, platform), "channel file")?.trim();
    if (stored === "stable" || stored === "beta") return stored;
  } catch {
    // Fall back to binary's built-in channel if file is unreadable.
  }
  return binaryChannel;
}

/** Reads whether installation-wide updates are enabled (`true` unless `<dataDir>/updates` says `"off"`). */
export function readUpdatesEnabled(env: EnvMap, platform: NodeJS.Platform): boolean {
  try {
    const stored = readOwnerOnlyFile(updatesFilePath(env, platform), "updates setting")?.trim().toLowerCase();
    return stored !== "off";
  } catch {
    return true;
  }
}

/** Writes the installation-wide updates toggle (`"on"` or `"off"`). Never touches `AVIOOS_UPDATES`. */
export function writeUpdatesEnabled(env: EnvMap, platform: NodeJS.Platform, enabled: boolean): void {
  ensurePrivateDir(dataDir(env, platform));
  writePrivateFile(updatesFilePath(env, platform), `${enabled ? "on" : "off"}\n`);
}

/** Validates and normalizes an HTTPS update feed base URL (no credentials, query, fragment, whitespace, or control chars). */
function normalizeFeedUrl(raw: string): string | null {
  if (/[\x00-\x1f\x7f\s?#]/.test(raw)) return null;
  if (!isStrictHttpsUrl(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.search !== "" || u.hash !== "") return null;
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.origin}${path}`;
}

/** Reads the installation's feed base URL (`<dataDir>/feed` or `DEFAULT_FEED_URL`). */
export function readFeedUrl(env: EnvMap, platform: NodeJS.Platform): string {
  try {
    const stored = readOwnerOnlyFile(feedFilePath(env, platform), "feed setting")?.trim();
    if (stored) {
      const normalized = normalizeFeedUrl(stored);
      if (normalized !== null) return normalized;
    }
  } catch {
    // Fall back to default feed.
  }
  return DEFAULT_FEED_URL;
}

/** Writes a custom HTTPS feed URL (`default` restores `DEFAULT_FEED_URL`). */
export function writeFeedUrl(env: EnvMap, platform: NodeJS.Platform, url: string): string {
  const trimmed = url.trim();
  const next = trimmed === "default" ? DEFAULT_FEED_URL : normalizeFeedUrl(trimmed);
  if (next === null) {
    throw new CliError("remote.insecure", "update feed URL must be a plain https:// base URL without credentials, query, or fragment", {
      exitCode: EXIT_FAIL,
    });
  }
  ensurePrivateDir(dataDir(env, platform));
  writePrivateFile(feedFilePath(env, platform), `${next}\n`);
  return next;
}

function readUpdateCache(env: EnvMap, platform: NodeJS.Platform): UpdateCacheFile | null {
  try {
    const raw = readOwnerOnlyFile(updateCachePath(env, platform), "update cache");
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<UpdateCacheFile>;
    if (
      typeof parsed.checked_at !== "string" ||
      typeof parsed.channel !== "string" ||
      typeof parsed.feed !== "string" ||
      typeof parsed.release_raw !== "string" ||
      typeof parsed.release_sig !== "string"
    ) {
      return null;
    }
    return parsed as UpdateCacheFile;
  } catch {
    return null;
  }
}

function writeUpdateCache(env: EnvMap, platform: NodeJS.Platform, entry: UpdateCacheFile): void {
  ensurePrivateDir(dataDir(env, platform));
  writePrivateFile(updateCachePath(env, platform), `${JSON.stringify(entry, null, 2)}\n`);
}

/** Re-verifies raw manifest + freshness strings against trust roots and produces an `UpdateCheckResult`. */
function evaluateRawRelease(
  releaseRaw: string,
  releaseSig: string,
  freshRaw: string | undefined,
  freshSig: string | undefined,
  ctx: Pick<
    UpdateCheckContext,
    "platform" | "arch" | "target" | "osVersion" | "kernel" | "plistPath" | "currentVersion" | "binaryChannel" | "roots" | "now"
  >,
  channel: ReleaseChannel,
  checkedAt: string,
  fromCache: boolean,
): UpdateCheckResult {
  const roots = ctx.roots ?? trustRootsForChannel(ctx.binaryChannel);
  const releaseBytes = new TextEncoder().encode(releaseRaw);
  const freshBytes = freshRaw !== undefined ? new TextEncoder().encode(freshRaw) : null;
  const now = (ctx.now ?? (() => new Date()))();

  // DI7: verify release.json signature & channel and ALWAYS verify fresh.json even when the signed
  // release is older than `currentVersion`, so a freeze/rollback replay without fresh.json or with
  // an expired fresh.json still surfaces `notice: "release.expired"` ("cannot tell whether up to date")
  // while never offering or installing a non-newer release.
  const verified = verifyRelease(releaseBytes, releaseSig, {
    currentVersion: ctx.currentVersion,
    channel,
    roots,
    freshBytes,
    freshSig: freshSig ?? null,
    now,
    allowSameVersion: true,
    allowOlderVersion: true,
  });
  const isNewer = compareVersions(verified.manifest.version, ctx.currentVersion) > 0;
  if (isNewer) {
    const resolvedTarget =
      ctx.target ?? (ctx.platform === "darwin" && (ctx.arch ?? process.arch) === "arm64" ? "darwin-arm64" : undefined);
    const minOs = resolvedTarget ? verified.manifest.files[resolvedTarget]?.min_os : undefined;
    if (resolvedTarget && minOs !== undefined) {
      const osCheck = checkMinOsForTarget({
        platform: ctx.platform,
        target: resolvedTarget,
        minOs,
        osVersion: ctx.osVersion,
        kernel: ctx.kernel,
        plistPath: ctx.plistPath,
        nextVersion: verified.manifest.version,
        currentVersion: ctx.currentVersion,
      });
      if (!osCheck.ok) {
        return {
          available: null,
          verified: null,
          checkedAt,
          fromCache,
          notice: osCheck.notice,
          message: osCheck.message,
        };
      }
    }
  }
  return {
    available: isNewer
      ? {
          version: verified.manifest.version,
          channel: verified.manifest.channel,
          changes: verified.manifest.changes,
        }
      : null,
    verified: isNewer ? verified : null,
    checkedAt,
    fromCache,
    ...(verified.freshness.notice !== undefined
      ? { notice: verified.freshness.notice, message: verified.freshness.message }
      : {}),
  };
}

/**
 * DI9: checks for updates at most once every 24 hours across the entire installation.
 * - Sends strictly `User-Agent: avioos` and nothing else (no version, no id, no count).
 * - Saves raw `release.json` + `.sig` + `fresh.json` + `.sig` in `<dataDir>/update-cache.json` (`0600`).
 * - Every reader re-verifies the signature from scratch against its own trust roots.
 * - When updates are off (`settingEnabled === false` or `<dataDir>/updates` is `"off"`), makes NO network request.
 */
export async function checkForUpdate(ctx: UpdateCheckContext): Promise<UpdateCheckResult> {
  const now = (ctx.now ?? (() => new Date()))();
  const channel = readInstallChannel(ctx.env, ctx.platform, ctx.binaryChannel);
  const feed = readFeedUrl(ctx.env, ctx.platform);

  if (ctx.settingEnabled === false || (!ctx.force && !readUpdatesEnabled(ctx.env, ctx.platform))) {
    return { available: null, verified: null, checkedAt: null, fromCache: true };
  }

  // Check shared daily cache first (DI9: fetched at most once a day for all profiles).
  if (!ctx.force) {
    const cached = readUpdateCache(ctx.env, ctx.platform);
    if (cached !== null && cached.channel === channel && cached.feed === feed) {
      const checkedMs = Date.parse(cached.checked_at);
      const age = now.getTime() - checkedMs;
      if (!Number.isNaN(checkedMs) && age >= 0 && age < UPDATE_CHECK_INTERVAL_MS) {
        return evaluateRawRelease(
          cached.release_raw,
          cached.release_sig,
          cached.fresh_raw,
          cached.fresh_sig,
          ctx,
          channel,
          cached.checked_at,
          true,
        );
      }
    }
  }

  const fetcher =
    ctx.fetchBytes ??
    ((url: string, maxBytes: number) =>
      fetchBoundedHttps(url, { maxBytes, userAgent: "avioos", ca: ctx.ca }));

  const base = `${feed}/${channel}`;
  const releaseBytes = await fetcher(`${base}/release.json`, MAX_RELEASE_JSON_BYTES);
  const releaseSigBytes = await fetcher(`${base}/release.json.sig`, MAX_SIG_BYTES);

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  // `fresh.json` is optional for taking a verified newer release (missing/invalid yields `release.expired` notice).
  let freshRaw: string | undefined;
  let freshSig: string | undefined;
  try {
    const fb = await fetcher(`${base}/fresh.json`, MAX_FRESH_JSON_BYTES);
    const fsb = await fetcher(`${base}/fresh.json.sig`, MAX_SIG_BYTES);
    freshRaw = decoder.decode(fb);
    freshSig = decoder.decode(fsb);
  } catch {
    freshRaw = undefined;
    freshSig = undefined;
  }

  const releaseRaw = decoder.decode(releaseBytes);
  const releaseSig = decoder.decode(releaseSigBytes);
  const checkedAt = now.toISOString();

  // Verify BEFORE writing to the shared cache so invalid/forged payloads are never cached!
  const result = evaluateRawRelease(releaseRaw, releaseSig, freshRaw, freshSig, ctx, channel, checkedAt, false);

  writeUpdateCache(ctx.env, ctx.platform, {
    checked_at: checkedAt,
    channel,
    feed,
    release_raw: releaseRaw,
    release_sig: releaseSig,
    ...(freshRaw !== undefined && freshSig !== undefined ? { fresh_raw: freshRaw, fresh_sig: freshSig } : {}),
  });

  return result;
}

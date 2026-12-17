#!/usr/bin/env bun
// DI6, DI7, DI14, DI15: builds SHA256SUMS, release.json + release.json.sig, and fresh.json + fresh.json.sig
// from the five avioos release archives (Linux `.gz`, macOS `.zip`) in `--dir <folder>`.
// Signing keys are read strictly from environment variables (never argv) and fail clearly if unset.

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkSizeGrowth,
  expectedAssetForTarget,
  isBundleTarget,
  isStrictHttpsUrl,
  MAX_FRESH_JSON_BYTES,
  MAX_FRESH_WINDOW_MS,
  MAX_RELEASE_JSON_BYTES,
  parseVersion,
  RELEASE_TARGETS,
  sha256Hex,
  signBytes,
  versionMatchesChannel,
  type FreshnessManifest,
  type ReleaseFileEntry,
  type ReleaseManifest,
  type ReleaseTarget,
  type SignedKeyRotation,
} from "../../src/cli/release";
import type { ReleaseChannel } from "../../src/cli/version";
import { measureZipUnpackedSize } from "../../src/cli/zip";
import { MIN_MACOS_VERSION } from "../../src/server/system";

export interface BuildReleaseInput {
  dir: string;
  version: string;
  channel: ReleaseChannel;
  baseUrl: string;
  changes: string;
  releasePrivateKey: string;
  freshnessPrivateKey: string;
  /** Optional raw binary sizes per target (if `.gz` is unpacked to measure when omitted). */
  unpackedSizes?: Partial<Record<ReleaseTarget, number>>;
  /** Optional offline-signed key rotations carried in every release after a rotation (DI7). */
  rotations?: SignedKeyRotation[];
  /** Optional previous release manifest to check the 10% size-growth bound (DI14). */
  previousManifest?: ReleaseManifest;
  /** Optional minimum OS version override per target (defaults to `MIN_MACOS_VERSION` for `darwin-arm64`). */
  minOsByTarget?: Partial<Record<ReleaseTarget, string>>;
  now?: Date;
}

export interface BuiltReleaseArtifacts {
  sha256sums: string;
  releaseBytes: Uint8Array;
  releaseSig: string;
  freshBytes: Uint8Array;
  freshSig: string;
  manifest: ReleaseManifest;
  fresh: FreshnessManifest;
  sizeAlerts: Array<{ target: ReleaseTarget; previous: number; current: number; pct: number }>;
}

/** Builds and signs all release metadata files deterministically from the 5 release archives (`.gz` / `.zip`) in `input.dir`. */
export function buildReleaseMetadata(input: BuildReleaseInput): BuiltReleaseArtifacts {
  if (parseVersion(input.version) === null || !versionMatchesChannel(input.version, input.channel)) {
    throw new Error(`Invalid release version ${input.version} for channel ${input.channel}`);
  }
  const now = input.now ?? new Date();
  const baseUrl = input.baseUrl.replace(/\/+$/, "");
  if (!isStrictHttpsUrl(baseUrl)) {
    throw new Error(`baseUrl must be a valid https:// URL without credentials (got ${baseUrl})`);
  }

  const files: Partial<Record<ReleaseTarget, ReleaseFileEntry>> = {};
  const sumLines: string[] = [];

  for (const target of RELEASE_TARGETS) {
    const asset = expectedAssetForTarget(target);
    const filePath = join(input.dir, asset);
    if (!existsSync(filePath)) {
      throw new Error(`Missing release artifact: ${filePath}`);
    }
    const archiveBytes = new Uint8Array(readFileSync(filePath));
    const size = statSync(filePath).size;
    if (archiveBytes.byteLength !== size || size === 0) {
      throw new Error(`Invalid archive size for ${asset}`);
    }
    const digest = sha256Hex(archiveBytes);
    const unpackedSize =
      input.unpackedSizes?.[target] ??
      (isBundleTarget(target) ? measureZipUnpackedSize(archiveBytes) : Bun.gunzipSync(archiveBytes).byteLength);

    const minOs = input.minOsByTarget?.[target] ?? (isBundleTarget(target) ? MIN_MACOS_VERSION : undefined);
    files[target] = {
      asset,
      url: `${baseUrl}/${asset}`,
      sha256: digest,
      size,
      unpacked_size: unpackedSize,
      ...(minOs !== undefined ? { min_os: minOs } : {}),
    };
    sumLines.push(`${digest}  ${asset}`);
  }

  const sizeAlerts = input.previousManifest ? checkSizeGrowth(files, input.previousManifest.files) : [];
  let changes = input.changes.trim();
  if (sizeAlerts.length > 0 && !/size/i.test(changes)) {
    const summary = sizeAlerts.map(a => `${a.target}: +${a.pct}% (${a.previous} -> ${a.current} bytes)`).join(", ");
    throw new Error(`DI14 size growth > 10% requires an explanation in changes (${summary})`);
  }

  const manifest: ReleaseManifest = {
    version: input.version,
    channel: input.channel,
    date: now.toISOString(),
    changes,
    files,
    ...(input.rotations && input.rotations.length > 0 ? { rotations: input.rotations } : {}),
  };

  const releaseText = `${JSON.stringify(manifest, null, 2)}\n`;
  const releaseBytes = new TextEncoder().encode(releaseText);
  if (releaseBytes.byteLength > MAX_RELEASE_JSON_BYTES) {
    throw new Error(`release.json exceeds ${MAX_RELEASE_JSON_BYTES} bytes (${releaseBytes.byteLength})`);
  }
  const releaseSig = `${signBytes(releaseBytes, input.releasePrivateKey)}\n`;

  const expires = new Date(now.getTime() + MAX_FRESH_WINDOW_MS).toISOString();
  const fresh: FreshnessManifest = {
    release_sha256: sha256Hex(releaseBytes),
    channel: input.channel,
    expires,
  };
  const freshText = `${JSON.stringify(fresh, null, 2)}\n`;
  const freshBytes = new TextEncoder().encode(freshText);
  if (freshBytes.byteLength > MAX_FRESH_JSON_BYTES) {
    throw new Error(`fresh.json exceeds ${MAX_FRESH_JSON_BYTES} bytes (${freshBytes.byteLength})`);
  }
  const freshSig = `${signBytes(freshBytes, input.freshnessPrivateKey)}\n`;

  const sha256sums = `${sumLines.join("\n")}\n`;

  return { sha256sums, releaseBytes, releaseSig, freshBytes, freshSig, manifest, fresh, sizeAlerts };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const dir = getFlag("--dir");
  const version = getFlag("--version");
  const channel = getFlag("--channel") as ReleaseChannel | undefined;
  const baseUrl = getFlag("--base-url");
  const changesFile = getFlag("--changes-file");
  const changesInline = getFlag("--changes");
  const rotationsFile = getFlag("--rotations-file");
  const prevFile = getFlag("--previous-manifest");

  if (!dir || !version || !channel || !baseUrl || (channel !== "stable" && channel !== "beta" && channel !== "dev")) {
    console.error("Usage: bun scripts/release/build-release.ts --dir <dir> --version <ver> --channel <stable|beta|dev> --base-url <https://...> [--changes <text> | --changes-file <file>]");
    process.exit(2);
  }

  const keyEnvName = channel === "dev" ? "AVIOOS_DEV_SIGNING_KEY" : "AVIOOS_RELEASE_SIGNING_KEY";
  const freshEnvName = channel === "dev" ? "AVIOOS_DEV_FRESHNESS_SIGNING_KEY" : "AVIOOS_FRESHNESS_SIGNING_KEY";
  const releasePrivateKey = process.env[keyEnvName];
  const freshnessPrivateKey = process.env[freshEnvName];
  if (!releasePrivateKey) {
    console.error(`Missing required signing secret in environment: ${keyEnvName}`);
    process.exit(1);
  }
  if (!freshnessPrivateKey) {
    console.error(`Missing required signing secret in environment: ${freshEnvName}`);
    process.exit(1);
  }

  const changes = changesFile ? readFileSync(changesFile, "utf8") : (changesInline ?? `avioos ${version}`);
  const rotations = rotationsFile && existsSync(rotationsFile)
    ? (JSON.parse(readFileSync(rotationsFile, "utf8")) as SignedKeyRotation[])
    : undefined;
  const previousManifest = prevFile && existsSync(prevFile)
    ? (JSON.parse(readFileSync(prevFile, "utf8")) as ReleaseManifest)
    : undefined;

  const built = buildReleaseMetadata({
    dir,
    version,
    channel,
    baseUrl,
    changes,
    releasePrivateKey,
    freshnessPrivateKey,
    rotations,
    previousManifest,
  });

  writeFileSync(join(dir, "SHA256SUMS"), built.sha256sums, "utf8");
  writeFileSync(join(dir, "release.json"), built.releaseBytes);
  writeFileSync(join(dir, "release.json.sig"), built.releaseSig, "utf8");
  writeFileSync(join(dir, "fresh.json"), built.freshBytes);
  writeFileSync(join(dir, "fresh.json.sig"), built.freshSig, "utf8");
  console.log(`Built and signed release ${version} (${channel}) in ${dir}`);
}

// DI6, DI7, DI9, DI14: release manifest (`release.json` + `release.json.sig`), freshness attestation
// (`fresh.json` + `fresh.json.sig`), offline key rotation, bounded HTTPS download, SHA-256 verification,
// decompression size enforcement, semver comparison, and channel switching rules.

import { createHash, sign, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import {
  ED25519_KEY_HEX_RE,
  ED25519_SIG_HEX_RE,
  parseEd25519PrivateKey,
  parseEd25519PublicKey,
  type TrustRoots,
} from "./keys";
import { MIN_OS_RE } from "../server/system";
import type { ReleaseChannel } from "./version";
import { extractMacBundleZip } from "./zip";

/** DI6: the five release targets built and published for every release. */
export const RELEASE_TARGETS = [
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
] as const;

export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

/** DI6, DI15: macOS targets ship as signed `avioos.app` `.zip` archives; Linux targets ship as `.gz` binaries. */
export function isBundleTarget(target: ReleaseTarget): boolean {
  return target.startsWith("darwin-");
}

/** DI6, DI15: canonical release asset filename for `target`. */
export function expectedAssetForTarget(target: ReleaseTarget): string {
  return isBundleTarget(target) ? `avioos-${target}.zip` : `avioos-${target}.gz`;
}

/** DI7: `release.json` is read to 64 KiB at most. */
export const MAX_RELEASE_JSON_BYTES = 64 * 1024;
/** Maximum byte length of `fresh.json`. */
export const MAX_FRESH_JSON_BYTES = 8 * 1024;
/** Maximum byte length of a detached `.sig` file. */
export const MAX_SIG_BYTES = 512;
/** Maximum number of key-rotation entries allowed in a single manifest (prevents DoS). */
export const MAX_ROTATIONS = 16;
/** DI6: `fresh.json` `expires` is at most one week ahead. */
export const MAX_FRESH_WINDOW_MS = 7 * 24 * 3600_000;
/** DI7: a transfer that stalls for 30 seconds fails. */
export const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
/** Maximum compressed archive size accepted from a manifest (256 MiB). */
export const MAX_ARTIFACT_GZ_BYTES = 256 * 1024 * 1024;
/** Maximum uncompressed program size accepted from a manifest (512 MiB). */
export const MAX_ARTIFACT_UNPACKED_BYTES = 512 * 1024 * 1024;
/** DI7: exact administrator notice text when `fresh.json` is expired, missing, or unverifiable. */
export const RELEASE_EXPIRED_MESSAGE = "cannot tell whether up to date";

const MAX_HTTPS_REDIRECTS = 5;
const HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ROTATION_DOMAIN_PREFIX = "avioos-key-rotation-v1\n";
const ROTATIONS_MARKER = Buffer.from('"rotations"', "ascii");

export interface KeyRotationStatement {
  /** Strictly increasing positive integer generation. */
  generation: number;
  /** ISO 8601 timestamp when the rotation was signed. */
  issued: string;
  /** Which key is rotated (`"release"` / `"freshness"` for stable/beta, `"dev"` / `"dev-freshness"` for dev). */
  kind: "release" | "freshness" | "dev" | "dev-freshness";
  /** New 32-byte Ed25519 public key (64 lowercase hex chars). */
  key: string;
}

export interface SignedKeyRotation {
  /** Exact canonical JSON text signed by the offline key (verified before parsing). */
  payload: string;
  /** 64-byte Ed25519 signature (128 lowercase hex chars) over `ROTATION_DOMAIN_PREFIX + payload`. */
  signature: string;
}

export interface ReleaseFileEntry {
  /** Plain asset filename (`avioos-<target>.gz` or `.zip`, never used as a local filesystem path). */
  asset: string;
  /** HTTPS URL to download the release archive from. */
  url: string;
  /** SHA-256 hex digest of the archive (checked before unpacking). */
  sha256: string;
  /** Exact byte size of the archive. */
  size: number;
  /** Exact byte size of the uncompressed `avioos` program (DI7, DI14). */
  unpacked_size: number;
  /** Optional minimum OS version required for this target (e.g. `"26.0"` for `darwin-arm64`, DI6/A56). */
  min_os?: string;
}

export interface ReleaseManifest {
  version: string;
  channel: ReleaseChannel;
  date: string;
  changes: string;
  files: Partial<Record<ReleaseTarget, ReleaseFileEntry>>;
  /** DI7: offline-signed key rotations carried in every release after a rotation so older binaries follow it. */
  rotations?: SignedKeyRotation[];
}

export interface FreshnessManifest {
  /** SHA-256 hex digest of the exact bytes of `release.json`. */
  release_sha256: string;
  channel: ReleaseChannel;
  /** ISO 8601 expiration timestamp, at most 7 days ahead (DI6). */
  expires: string;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  preKind: "stable" | "beta" | "dev";
  preNum: number;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-(beta|dev)(?:\.(\d+))?)?$/;

/** Parses an avioos release version (`MAJOR.MINOR.PATCH`, `-beta.N`, `-dev.N`, or `0.0.0-dev`). */
export function parseVersion(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw);
  if (m === null) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const tag = m[4] as "beta" | "dev" | undefined;
  if (tag === undefined) {
    return { major, minor, patch, preKind: "stable", preNum: 0 };
  }
  const numStr = m[5];
  if (numStr === undefined) {
    if (tag === "dev" && major === 0 && minor === 0 && patch === 0) {
      return { major: 0, minor: 0, patch: 0, preKind: "dev", preNum: 0 };
    }
    return null;
  }
  const preNum = Number(numStr);
  if (!Number.isSafeInteger(preNum) || preNum < 0) return null;
  return { major, minor, patch, preKind: tag, preNum };
}

/** Verifies that `version`'s prerelease kind is valid for `channel` (prevents beta/dev versions in stable). */
export function versionMatchesChannel(version: string, channel: ReleaseChannel): boolean {
  const parsed = parseVersion(version);
  if (parsed === null) return false;
  if (channel === "stable") return parsed.preKind === "stable";
  if (channel === "dev") return parsed.preKind === "dev";
  return parsed.preKind === "beta" || parsed.preKind === "stable";
}

const PRE_RANK: Record<ParsedSemver["preKind"], number> = { dev: 0, beta: 1, stable: 2 };

/** Compares two avioos versions. Returns > 0 if `a` is newer than `b`, 0 if equal, < 0 if older. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === null || pb === null) {
    throw new CliError("release.not_newer", `invalid version comparison (${a} vs ${b})`, { exitCode: EXIT_FAIL });
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.preKind !== pb.preKind) return PRE_RANK[pa.preKind] - PRE_RANK[pb.preKind];
  return pa.preNum - pb.preNum;
}

/** Computes lowercase hex SHA-256 of bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Signs raw bytes with an Ed25519 private key, returning a 128-character lowercase hex signature. */
export function signBytes(bytes: Uint8Array, privateKeyInput: string): string {
  const key = parseEd25519PrivateKey(privateKeyInput, "signing key");
  return sign(null, bytes, key).toString("hex");
}

/** Verifies a 128-hex (64-byte) Ed25519 signature over exact raw bytes. Returns false on any length/format/crypto error. */
export function verifyBytesSignature(bytes: Uint8Array, sigText: string, publicKeyHex: string): boolean {
  if (sigText.length > MAX_SIG_BYTES) return false;
  const trimmed = sigText.trim().toLowerCase();
  if (!ED25519_SIG_HEX_RE.test(trimmed)) return false;
  let pub;
  try {
    pub = parseEd25519PublicKey(publicKeyHex);
  } catch {
    return false;
  }
  const sigBuf = Buffer.from(trimmed, "hex");
  if (sigBuf.length !== 64) return false;
  try {
    return verify(null, bytes, pub, sigBuf);
  } catch {
    return false;
  }
}

/** DI7: signs a key-rotation statement using the offline rotation key (with domain separation). */
export function signKeyRotation(statement: KeyRotationStatement, offlinePrivateKey: string): SignedKeyRotation {
  if (!Number.isSafeInteger(statement.generation) || statement.generation < 1) {
    throw new CliError("input.invalid", "rotation generation must be a positive safe integer", { exitCode: EXIT_USAGE });
  }
  if (!ED25519_KEY_HEX_RE.test(statement.key.toLowerCase())) {
    throw new CliError("input.invalid", "rotated key must be 64 lowercase hex chars", { exitCode: EXIT_USAGE });
  }
  if (Number.isNaN(Date.parse(statement.issued))) {
    throw new CliError("input.invalid", "rotation issued timestamp is invalid", { exitCode: EXIT_USAGE });
  }
  const payload = JSON.stringify({
    generation: statement.generation,
    issued: statement.issued,
    kind: statement.kind,
    key: statement.key.toLowerCase(),
  });
  const toSign = Buffer.from(`${ROTATION_DOMAIN_PREFIX}${payload}`, "utf8");
  const signature = signBytes(toSign, offlinePrivateKey);
  return { payload, signature };
}

/** DI7: verifies an offline-signed key rotation statement before parsing its JSON payload. */
export function verifyKeyRotation(signed: unknown, offlinePublicKeyHex: string): KeyRotationStatement | null {
  if (typeof signed !== "object" || signed === null || Array.isArray(signed)) return null;
  const obj = signed as { payload?: unknown; signature?: unknown };
  if (typeof obj.payload !== "string" || typeof obj.signature !== "string") return null;
  if (obj.signature.length > MAX_SIG_BYTES || Buffer.byteLength(obj.payload, "utf8") > 2048) return null;
  const toVerify = Buffer.from(`${ROTATION_DOMAIN_PREFIX}${obj.payload}`, "utf8");
  if (!verifyBytesSignature(toVerify, obj.signature, offlinePublicKeyHex)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(obj.payload);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const s = parsed as Record<string, unknown>;
  if (typeof s.generation !== "number" || !Number.isSafeInteger(s.generation) || s.generation < 1) return null;
  if (typeof s.issued !== "string" || Number.isNaN(Date.parse(s.issued))) return null;
  if (s.kind !== "release" && s.kind !== "freshness" && s.kind !== "dev" && s.kind !== "dev-freshness") return null;
  if (typeof s.key !== "string" || !ED25519_KEY_HEX_RE.test(s.key)) return null;
  return { generation: s.generation, issued: s.issued, kind: s.kind, key: s.key };
}

/** Ensures release, freshness, and offline public keys are all valid Ed25519 keys and pairwise distinct. */
function validateTrustRoots(roots: TrustRoots): { release: string; freshness: string; offline: string; releaseGen: number; freshnessGen: number } {
  parseEd25519PublicKey(roots.release, "release key");
  parseEd25519PublicKey(roots.freshness, "freshness key");
  parseEd25519PublicKey(roots.offline, "offline key");

  const release = roots.release.trim().toLowerCase();
  const freshness = roots.freshness.trim().toLowerCase();
  const offline = roots.offline.trim().toLowerCase();

  if (release === freshness || release === offline || freshness === offline) {
    throw new CliError("release.unsigned", "release, freshness, and offline keys must be distinct", { exitCode: EXIT_FAIL });
  }
  const releaseGen = roots.releaseGeneration ?? 0;
  const freshnessGen = roots.freshnessGeneration ?? 0;
  if (!Number.isSafeInteger(releaseGen) || releaseGen < 0 || !Number.isSafeInteger(freshnessGen) || freshnessGen < 0) {
    throw new CliError("release.unsigned", "invalid built-in key generation", { exitCode: EXIT_FAIL });
  }
  return { release, freshness, offline, releaseGen, freshnessGen };
}

/** Resolves effective release and freshness keys after applying valid offline-signed rotations strictly newer than built-in generations. */
export function resolveEffectiveKeys(
  roots: TrustRoots,
  channel: ReleaseChannel,
  rotations: readonly unknown[] | undefined,
): { release: string; freshness: string; rotatedRelease: boolean; rotatedFreshness: boolean } {
  const base = validateTrustRoots(roots);
  let release = base.release;
  let freshness = base.freshness;
  let releaseGen = base.releaseGen;
  let freshnessGen = base.freshnessGen;
  const wantReleaseKind = channel === "dev" ? "dev" : "release";
  const wantFreshnessKind = channel === "dev" ? "dev-freshness" : "freshness";

  if (Array.isArray(rotations)) {
    if (rotations.length > MAX_ROTATIONS) {
      throw new CliError("release.unsigned", `too many rotation entries (max ${MAX_ROTATIONS})`, { exitCode: EXIT_FAIL });
    }
    for (const item of rotations) {
      const verified = verifyKeyRotation(item, base.offline);
      if (verified === null) continue;
      if (verified.kind === wantReleaseKind && verified.generation > releaseGen) {
        releaseGen = verified.generation;
        release = verified.key;
      } else if (verified.kind === wantFreshnessKind && verified.generation > freshnessGen) {
        freshnessGen = verified.generation;
        freshness = verified.key;
      }
    }
  }

  if (release === freshness || release === base.offline || freshness === base.offline) {
    throw new CliError("release.unsigned", "rotated keys must remain distinct across roles", { exitCode: EXIT_FAIL });
  }

  return {
    release,
    freshness,
    rotatedRelease: releaseGen > base.releaseGen,
    rotatedFreshness: freshnessGen > base.freshnessGen,
  };
}

function validateReleaseManifestShape(parsed: unknown): ReleaseManifest {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("release.unsigned", "release.json must be a JSON object", { exitCode: EXIT_FAIL });
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.version !== "string" || parseVersion(obj.version) === null) {
    throw new CliError("release.unsigned", "release.json has an invalid version", { exitCode: EXIT_FAIL });
  }
  if (obj.channel !== "stable" && obj.channel !== "beta" && obj.channel !== "dev") {
    throw new CliError("release.channel", "release.json has an unknown channel", { exitCode: EXIT_FAIL });
  }
  if (!versionMatchesChannel(obj.version, obj.channel)) {
    throw new CliError("release.channel", `version ${obj.version} is not valid for channel ${obj.channel}`, { exitCode: EXIT_FAIL });
  }
  if (typeof obj.date !== "string" || Number.isNaN(Date.parse(obj.date))) {
    throw new CliError("release.unsigned", "release.json has an invalid date", { exitCode: EXIT_FAIL });
  }
  if (typeof obj.changes !== "string") {
    throw new CliError("release.unsigned", "release.json must include changes as text", { exitCode: EXIT_FAIL });
  }
  if (typeof obj.files !== "object" || obj.files === null || Array.isArray(obj.files)) {
    throw new CliError("release.unsigned", "release.json must include files map", { exitCode: EXIT_FAIL });
  }

  const files: Partial<Record<ReleaseTarget, ReleaseFileEntry>> = {};
  for (const [target, rawEntry] of Object.entries(obj.files as Record<string, unknown>)) {
    if (!(RELEASE_TARGETS as readonly string[]).includes(target)) continue;
    if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
      throw new CliError("release.unsigned", `invalid file entry for ${target}`, { exitCode: EXIT_FAIL });
    }
    const e = rawEntry as Record<string, unknown>;
    const expectedAsset = expectedAssetForTarget(target as ReleaseTarget);
    if (typeof e.asset !== "string" || e.asset !== expectedAsset) {
      throw new CliError("release.unsigned", `invalid asset name for ${target}`, { exitCode: EXIT_FAIL });
    }
    if (typeof e.url !== "string" || !isStrictHttpsUrl(e.url)) {
      throw new CliError("remote.insecure", `release file URL for ${target} must be https://`, { exitCode: EXIT_FAIL });
    }
    if (!new URL(e.url).pathname.endsWith(`/${expectedAsset}`)) {
      throw new CliError("release.unsigned", `release file URL for ${target} must end with /${expectedAsset}`, { exitCode: EXIT_FAIL });
    }
    if (typeof e.sha256 !== "string" || !SHA256_HEX_RE.test(e.sha256)) {
      throw new CliError("release.digest", `invalid sha256 for ${target}`, { exitCode: EXIT_FAIL });
    }
    if (typeof e.size !== "number" || !Number.isSafeInteger(e.size) || e.size <= 0 || e.size > MAX_ARTIFACT_GZ_BYTES) {
      throw new CliError("release.digest", `invalid archive size for ${target}`, { exitCode: EXIT_FAIL });
    }
    if (
      typeof e.unpacked_size !== "number" ||
      !Number.isSafeInteger(e.unpacked_size) ||
      e.unpacked_size <= 0 ||
      e.unpacked_size > MAX_ARTIFACT_UNPACKED_BYTES
    ) {
      throw new CliError("release.digest", `invalid unpacked size for ${target}`, { exitCode: EXIT_FAIL });
    }
    let minOs: string | undefined;
    if (e.min_os !== undefined) {
      if (typeof e.min_os !== "string" || e.min_os.length > 16 || !MIN_OS_RE.test(e.min_os)) {
        throw new CliError("release.unsigned", `invalid min_os for ${target}`, { exitCode: EXIT_FAIL });
      }
      minOs = e.min_os;
    }
    files[target as ReleaseTarget] = {
      asset: e.asset,
      url: e.url,
      sha256: e.sha256,
      size: e.size,
      unpacked_size: e.unpacked_size,
      ...(minOs !== undefined ? { min_os: minOs } : {}),
    };
  }

  let rotations: SignedKeyRotation[] | undefined;
  if (obj.rotations !== undefined) {
    if (!Array.isArray(obj.rotations) || obj.rotations.length > MAX_ROTATIONS) {
      throw new CliError("release.unsigned", "invalid rotations array in release.json", { exitCode: EXIT_FAIL });
    }
    rotations = [];
    for (const item of obj.rotations) {
      if (
        typeof item !== "object" ||
        item === null ||
        Array.isArray(item) ||
        typeof (item as { payload?: unknown }).payload !== "string" ||
        typeof (item as { signature?: unknown }).signature !== "string"
      ) {
        throw new CliError("release.unsigned", "malformed rotation entry in release.json", { exitCode: EXIT_FAIL });
      }
      rotations.push({ payload: (item as { payload: string }).payload, signature: (item as { signature: string }).signature });
    }
  }

  return {
    version: obj.version,
    channel: obj.channel,
    date: obj.date,
    changes: obj.changes,
    files,
    ...(rotations !== undefined ? { rotations } : {}),
  };
}

export interface FreshnessResult {
  fresh: boolean;
  expires?: string;
  /** DI7: `"release.expired"` notice when freshness cannot be proven (never a failure of a verified newer release). */
  notice?: "release.expired";
  /** Human-readable administrator message (`RELEASE_EXPIRED_MESSAGE` when not fresh). */
  message?: string;
  reason?: string;
}

/**
 * DI6, DI7: verifies `fresh.json` + `fresh.json.sig` against the effective freshness key ONLY.
 * A `fresh.json` signed by the release key, naming another `release.json`, exceeding 7 days, or expired
 * is NOT fresh (`{ fresh: false, notice: "release.expired", message: "cannot tell whether up to date" }`).
 */
export function verifyFreshness(
  freshBytes: Uint8Array,
  freshSigText: string,
  releaseBytes: Uint8Array,
  expectedChannel: ReleaseChannel,
  freshnessPublicKeyHex: string,
  now: Date = new Date(),
): FreshnessResult {
  const expired = (reason: string, expires?: string): FreshnessResult => ({
    fresh: false,
    notice: "release.expired",
    message: RELEASE_EXPIRED_MESSAGE,
    reason,
    ...(expires !== undefined ? { expires } : {}),
  });

  if (freshBytes.length === 0 || freshBytes.length > MAX_FRESH_JSON_BYTES) {
    return expired("fresh.json size out of bounds");
  }
  // DI7: verify signature over exact raw bytes BEFORE parsing JSON.
  if (!verifyBytesSignature(freshBytes, freshSigText, freshnessPublicKeyHex)) {
    return expired("fresh.json signature did not verify");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(freshBytes));
  } catch {
    return expired("fresh.json is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return expired("fresh.json is not a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const expectedSha = sha256Hex(releaseBytes);
  if (typeof obj.release_sha256 !== "string" || obj.release_sha256 !== expectedSha) {
    return expired("fresh.json names a different release.json");
  }
  if (obj.channel !== expectedChannel) {
    return expired("fresh.json channel mismatch");
  }
  if (typeof obj.expires !== "string") {
    return expired("fresh.json missing expires");
  }
  const expiresMs = Date.parse(obj.expires);
  if (Number.isNaN(expiresMs)) {
    return expired("fresh.json invalid expires");
  }
  const nowMs = now.getTime();
  if (nowMs > expiresMs) {
    return expired("fresh.json has expired", obj.expires);
  }
  if (expiresMs - nowMs > MAX_FRESH_WINDOW_MS) {
    return expired("fresh.json expires more than 7 days ahead", obj.expires);
  }
  return { fresh: true, expires: obj.expires };
}

export interface VerifyReleaseOptions {
  currentVersion: string;
  channel: ReleaseChannel;
  roots: TrustRoots;
  freshBytes?: Uint8Array | null;
  freshSig?: string | null;
  now?: Date;
  /** When true, skips the `version > currentVersion` check when equal (checking freshness of an already-installed version). */
  allowSameVersion?: boolean;
  /**
   * When true, skips the `version <= currentVersion` refusal so an update check can still inspect
   * `fresh.json` on an older signed manifest (DI7 freeze-attack detection). Callers MUST still enforce
   * `compareVersions(verified.manifest.version, currentVersion) > 0` before offering or installing a release.
   */
  allowOlderVersion?: boolean;
}

export interface VerifiedRelease {
  manifest: ReleaseManifest;
  sha256: string;
  freshness: FreshnessResult;
  effectiveKeys: { release: string; freshness: string; rotatedRelease: boolean; rotatedFreshness: boolean };
}

/**
 * DI6, DI7: verifies `release.json` + `release.json.sig` (and optional `fresh.json` + `fresh.json.sig`).
 * - Enforces <= 64 KiB and <= 512B sig before parsing.
 * - Verifies Ed25519 signature over exact raw bytes BEFORE parsing JSON (falling back to offline-signed
 *   rotations carried inside `release.json` only if `"rotations"` is present).
 * - Prevents key-rotation downgrade (strictly monotonic generations) and rejects superseded built-in keys.
 * - Rejects bad/wrong-length signature or malformed key (`release.unsigned`), wrong channel (`release.channel`),
 *   and non-newer version (`release.not_newer`).
 * - Checks `fresh.json` separately: an invalid/expired/mismatched `fresh.json` yields `notice: "release.expired"`
 *   ("cannot tell whether up to date") without blocking a verified newer release.
 */
export function verifyRelease(
  releaseBytes: Uint8Array,
  releaseSigText: string,
  options: VerifyReleaseOptions,
): VerifiedRelease {
  if (releaseBytes.length === 0 || releaseBytes.length > MAX_RELEASE_JSON_BYTES) {
    throw new CliError("release.unsigned", `release.json exceeds ${MAX_RELEASE_JSON_BYTES} byte limit`, { exitCode: EXIT_FAIL });
  }
  if (releaseSigText.length > MAX_SIG_BYTES) {
    throw new CliError("release.unsigned", "release.json.sig exceeds maximum length", { exitCode: EXIT_FAIL });
  }

  // Validate all three trust roots upfront (malformed or non-distinct keys refused immediately).
  const base = validateTrustRoots(options.roots);

  const sigTrimmed = releaseSigText.trim().toLowerCase();
  if (!ED25519_SIG_HEX_RE.test(sigTrimmed)) {
    throw new CliError("release.unsigned", "release.json.sig has invalid format or length", { exitCode: EXIT_FAIL });
  }

  // Step 1: verify exact raw bytes against built-in release key BEFORE parsing JSON (DI7).
  const verifiedWithBuiltin = verifyBytesSignature(releaseBytes, sigTrimmed, base.release);
  let parsedRaw: unknown;
  let effectiveKeys = {
    release: base.release,
    freshness: base.freshness,
    rotatedRelease: false,
    rotatedFreshness: false,
  };

  if (!verifiedWithBuiltin) {
    // Fast-reject without invoking JSON.parse when no `"rotations"` key is present (DI7).
    if (!Buffer.from(releaseBytes.buffer, releaseBytes.byteOffset, releaseBytes.byteLength).includes(ROTATIONS_MARKER)) {
      throw new CliError("release.unsigned", "release.json signature did not verify", { exitCode: EXIT_FAIL });
    }
    try {
      parsedRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(releaseBytes));
    } catch (error) {
      throw new CliError("release.unsigned", "release.json signature did not verify", { exitCode: EXIT_FAIL, cause: error });
    }
    const candidateRotations =
      typeof parsedRaw === "object" && parsedRaw !== null && !Array.isArray(parsedRaw)
        ? ((parsedRaw as Record<string, unknown>).rotations as unknown[] | undefined)
        : undefined;
    effectiveKeys = resolveEffectiveKeys(options.roots, options.channel, candidateRotations);
    if (!effectiveKeys.rotatedRelease || !verifyBytesSignature(releaseBytes, sigTrimmed, effectiveKeys.release)) {
      throw new CliError("release.unsigned", "release.json signature did not verify", { exitCode: EXIT_FAIL });
    }
  } else {
    try {
      parsedRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(releaseBytes));
    } catch (error) {
      throw new CliError("release.unsigned", "verified release.json is not valid JSON", { exitCode: EXIT_FAIL, cause: error });
    }
    const candidateRotations =
      typeof parsedRaw === "object" && parsedRaw !== null && !Array.isArray(parsedRaw)
        ? ((parsedRaw as Record<string, unknown>).rotations as unknown[] | undefined)
        : undefined;
    effectiveKeys = resolveEffectiveKeys(options.roots, options.channel, candidateRotations);
    // Reject manifests signed by a superseded built-in release key when a valid higher-generation rotation is present.
    if (effectiveKeys.rotatedRelease && !verifyBytesSignature(releaseBytes, sigTrimmed, effectiveKeys.release)) {
      throw new CliError("release.unsigned", "release.json signed by superseded release key", { exitCode: EXIT_FAIL });
    }
  }

  const manifest = validateReleaseManifestShape(parsedRaw);

  if (manifest.channel !== options.channel) {
    throw new CliError(
      "release.channel",
      `release is for channel ${manifest.channel}, expected ${options.channel}`,
      { exitCode: EXIT_FAIL },
    );
  }

  const cmp = compareVersions(manifest.version, options.currentVersion);
  if (
    (cmp < 0 && !options.allowOlderVersion) ||
    (cmp === 0 && !options.allowSameVersion && !options.allowOlderVersion)
  ) {
    throw new CliError(
      "release.not_newer",
      `release ${manifest.version} is not newer than ${options.currentVersion}`,
      { exitCode: EXIT_FAIL },
    );
  }

  const freshness: FreshnessResult =
    options.freshBytes != null && options.freshSig != null
      ? verifyFreshness(options.freshBytes, options.freshSig, releaseBytes, options.channel, effectiveKeys.freshness, options.now)
      : { fresh: false, notice: "release.expired", message: RELEASE_EXPIRED_MESSAGE, reason: "fresh.json not provided" };

  return {
    manifest,
    sha256: sha256Hex(releaseBytes),
    freshness,
    effectiveKeys,
  };
}

/** DI7: checks exact archive size and SHA-256 BEFORE parsing or unpacking any archive bytes. */
export function verifyArchiveDigest(archiveBytes: Uint8Array, entry: ReleaseFileEntry): void {
  if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_ARTIFACT_GZ_BYTES) {
    throw new CliError("release.digest", `invalid expected archive size for ${entry.asset}`, { exitCode: EXIT_FAIL });
  }
  if (!Number.isSafeInteger(entry.unpacked_size) || entry.unpacked_size <= 0 || entry.unpacked_size > MAX_ARTIFACT_UNPACKED_BYTES) {
    throw new CliError("release.digest", `invalid expected unpacked size for ${entry.asset}`, { exitCode: EXIT_FAIL });
  }
  if (archiveBytes.byteLength !== entry.size) {
    throw new CliError(
      "release.digest",
      `archive size mismatch for ${entry.asset}: expected ${entry.size} bytes, got ${archiveBytes.byteLength}`,
      { exitCode: EXIT_FAIL },
    );
  }
  const actualSha = sha256Hex(archiveBytes);
  if (actualSha !== entry.sha256) {
    throw new CliError(
      "release.digest",
      `SHA-256 mismatch for ${entry.asset}: expected ${entry.sha256}, got ${actualSha}`,
      { exitCode: EXIT_FAIL },
    );
  }
}

/**
 * DI7: checks exact archive size and SHA-256 of `.gz` bytes BEFORE unpacking, then unpacks bounded strictly
 * to `entry.unpacked_size` (`maxOutputLength`) to block decompression bombs, and verifies exact output length.
 */
export function verifyAndUnpackArtifact(gzBytes: Uint8Array, entry: ReleaseFileEntry): Uint8Array {
  verifyArchiveDigest(gzBytes, entry);
  let unpacked: Buffer;
  try {
    unpacked = gunzipSync(gzBytes, { maxOutputLength: entry.unpacked_size });
  } catch (error) {
    throw new CliError("release.digest", `failed to unpack ${entry.asset} within ${entry.unpacked_size} bytes`, {
      exitCode: EXIT_FAIL,
      cause: error,
    });
  }
  if (unpacked.byteLength !== entry.unpacked_size) {
    throw new CliError(
      "release.digest",
      `unpacked size mismatch for ${entry.asset}: expected ${entry.unpacked_size} bytes, got ${unpacked.byteLength}`,
      { exitCode: EXIT_FAIL },
    );
  }
  return new Uint8Array(unpacked.buffer, unpacked.byteOffset, unpacked.byteLength);
}

/**
 * DI7, DI15: checks exact `.zip` size and SHA-256 BEFORE parsing any zip bytes, then strictly
 * validates and extracts `avioos.app` into `stageDir` enforcing exact `entry.unpacked_size`.
 */
export function verifyAndExtractBundleZip(zipBytes: Uint8Array, entry: ReleaseFileEntry, stageDir: string): string {
  verifyArchiveDigest(zipBytes, entry);
  return extractMacBundleZip(zipBytes, stageDir, entry.unpacked_size);
}

/** Strict HTTPS URL validator (rejects `http://`, credentials in URL, or non-https schemes). */
export function isStrictHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}

export interface BoundedFetchOptions {
  maxBytes: number;
  stallTimeoutMs?: number;
  /** DI9: defaults strictly to `"avioos"` (never sends version, machine id, or telemetry). */
  userAgent?: string;
  ca?: string;
  /** Told how many bytes have come so far, after each piece. */
  onBytes?: (received: number) => void;
}

/**
 * DI7, DI9: fetches a public release artifact strictly over HTTPS with certificate verification,
 * HTTPS-only redirect following (up to 5 hops), byte cap enforced while streaming, and stall timeout.
 */
export async function fetchBoundedHttps(url: string, options: BoundedFetchOptions): Promise<Uint8Array> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
    throw new CliError("input.invalid", "maxBytes must be a positive safe integer", { exitCode: EXIT_USAGE });
  }
  if (!isStrictHttpsUrl(url)) {
    throw new CliError("remote.insecure", `release URL must use https:// (${url})`, { exitCode: EXIT_FAIL });
  }
  const stallTimeoutMs = options.stallTimeoutMs ?? DOWNLOAD_STALL_TIMEOUT_MS;
  const userAgent = options.userAgent ?? "avioos";

  let currentUrl = url;
  let response: Response | null = null;
  let activeController: AbortController | null = null;

  for (let hop = 0; hop <= MAX_HTTPS_REDIRECTS; hop++) {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(new Error("transfer stalled")), stallTimeoutMs);
    try {
      const init: RequestInit & { tls?: { rejectUnauthorized: boolean; ca?: string } } = {
        method: "GET",
        headers: {
          "user-agent": userAgent,
          "accept-encoding": "identity",
        },
        credentials: "omit",
        redirect: "manual",
        signal: controller.signal,
        tls: options.ca === undefined ? { rejectUnauthorized: true } : { rejectUnauthorized: true, ca: options.ca },
      };
      response = await fetch(currentUrl, init);
    } catch (error) {
      clearTimeout(timer);
      throw new CliError("server.failed", `download failed from ${currentUrl}`, { exitCode: EXIT_FAIL, cause: error });
    }
    clearTimeout(timer);

    if (HTTP_REDIRECT_STATUSES.has(response.status)) {
      const loc = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!loc) {
        throw new CliError("remote.insecure", `redirect without Location from ${currentUrl}`, { exitCode: EXIT_FAIL });
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(loc, currentUrl).href;
      } catch (error) {
        throw new CliError("remote.insecure", "malformed redirect Location header", { exitCode: EXIT_FAIL, cause: error });
      }
      if (!isStrictHttpsUrl(nextUrl)) {
        throw new CliError("remote.insecure", "refused redirect to non-https URL", { exitCode: EXIT_FAIL });
      }
      if (hop === MAX_HTTPS_REDIRECTS) {
        throw new CliError("server.failed", `too many redirects fetching ${url}`, { exitCode: EXIT_FAIL });
      }
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  if (response === null || !response.ok) {
    await response?.body?.cancel().catch(() => {});
    throw new CliError("server.failed", `HTTP ${response?.status ?? 0} fetching ${currentUrl}`, { exitCode: EXIT_FAIL });
  }

  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > options.maxBytes) {
    activeController?.abort(new Error("response too large"));
    await response.body?.cancel().catch(() => {});
    throw new CliError("release.digest", `response exceeds ${options.maxBytes} byte limit`, { exitCode: EXIT_FAIL });
  }

  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readResult = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            activeController?.abort(new Error("transfer stalled"));
            reject(new Error("transfer stalled"));
          }, stallTimeoutMs);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (readResult.done) break;
      const chunk = readResult.value;
      total += chunk.byteLength;
      if (total > options.maxBytes) {
        activeController?.abort(new Error("response too large"));
        await reader.cancel().catch(() => {});
        throw new CliError("release.digest", `download exceeded ${options.maxBytes} byte limit`, { exitCode: EXIT_FAIL });
      }
      chunks.push(chunk);
      options.onBytes?.(total);
    }
  } catch (error) {
    activeController?.abort(error);
    await reader.cancel().catch(() => {});
    if (error instanceof CliError) throw error;
    throw new CliError("server.failed", `download stalled or interrupted from ${currentUrl}`, { exitCode: EXIT_FAIL, cause: error });
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * DI9: validates `avioos channel <target>`.
 * Moving to or from `dev` is refused (`release.channel`) because `dev` and `stable`/`beta` never trust each other's keys.
 */
export function validateChannelSwitch(currentChannel: ReleaseChannel, target: string): "stable" | "beta" {
  if (target !== "stable" && target !== "beta" && target !== "dev") {
    throw new CliError("input.invalid", `unknown channel ${JSON.stringify(target)} (expected stable or beta)`, { exitCode: EXIT_USAGE });
  }
  if (target === "dev" || currentChannel === "dev") {
    throw new CliError(
      "release.channel",
      "cannot switch to or from dev channel; install the target channel's program directly",
      { exitCode: EXIT_FAIL },
    );
  }
  return target;
}

/** DI14: checks whether any target binary grew more than 10% over the previous release without an explanation. */
export function checkSizeGrowth(
  currentFiles: Partial<Record<ReleaseTarget, ReleaseFileEntry>>,
  previousFiles: Partial<Record<ReleaseTarget, ReleaseFileEntry>>,
): Array<{ target: ReleaseTarget; previous: number; current: number; pct: number }> {
  const alerts: Array<{ target: ReleaseTarget; previous: number; current: number; pct: number }> = [];
  for (const target of RELEASE_TARGETS) {
    const cur = currentFiles[target];
    const prev = previousFiles[target];
    if (!cur || !prev || prev.unpacked_size <= 0) continue;
    const pct = ((cur.unpacked_size - prev.unpacked_size) / prev.unpacked_size) * 100;
    if (pct > 10) {
      alerts.push({ target, previous: prev.unpacked_size, current: cur.unpacked_size, pct: Math.round(pct * 10) / 10 });
    }
  }
  return alerts;
}

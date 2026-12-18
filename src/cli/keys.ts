// DI6, DI7: built-in Ed25519 public keys and strict key-decoding helpers for avioos releases.
//
// IMPORTANT: Real production keys (release, freshness, dev, offline rotation) are NOT generated
// or committed here yet — they are set up separately with the repository owner before the first
// signed release. Until configured, the built-in constants remain empty so verification refuses
// unconfigured builds cleanly (`release.unsigned`), while tests generate temporary Ed25519 pairs.

import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { CliError, EXIT_FAIL } from "./errors";
import type { ReleaseChannel } from "./version";

/** 32-byte raw Ed25519 public key encoded as 64 lowercase hex characters. */
export const ED25519_KEY_HEX_RE = /^[0-9a-f]{64}$/;
/** 64-byte raw Ed25519 signature encoded as 128 lowercase hex characters. */
export const ED25519_SIG_HEX_RE = /^[0-9a-f]{128}$/;
/** DI15: Apple Developer ID Team ID (10 uppercase alphanumeric characters). */
export const APPLE_TEAM_ID_RE = /^[A-Z0-9]{10}$/;

/**
 * DI15: pinned Apple Developer ID Team ID (`subject.OU`) enforced by `/usr/bin/codesign -R`
 * for `stable` and `beta` macOS `avioos.app` bundles. The same value is pinned in `install.sh`
 * (`release.test.ts` checks they agree); an empty value makes `stable`/`beta` verification fail closed.
 */
export const BUILTIN_APPLE_TEAM_ID = "MWDNLBPYH3";

// RFC 8410 ASN.1 DER prefixes for raw 32-byte Ed25519 public and private (seed) keys.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * Built-in public keys for `stable` and `beta` releases (DI6, DI7).
 * Generated with `scripts/release/make-keys.ts` (2026-12-17); the private keys are kept in the protected
 * `release` GitHub environment (never reachable by PR or push workflows).
 */
export const BUILTIN_RELEASE_PUBLIC_KEY = "11f8522381b21324653b579ae15568e4da2bce9b10c10aeec343904e1cd9167f";
export const BUILTIN_RELEASE_KEY_GENERATION = 0;

export const BUILTIN_FRESHNESS_PUBLIC_KEY = "035bae158f999ae3e8f2ba0a2f61ea06578fe626379bf80017da318cfe251d6b";
export const BUILTIN_FRESHNESS_KEY_GENERATION = 0;

export const BUILTIN_OFFLINE_PUBLIC_KEY = "39940446c0ede296a21dec39b68791d5b1ed2e622eee429bcb117aea2511d69b";

/**
 * Built-in public key for `dev` releases built on `main` merges (DI6, DI7).
 * A `stable` or `beta` binary NEVER trusts this key, and a `dev` binary NEVER trusts
 * `BUILTIN_RELEASE_PUBLIC_KEY`.
 */
export const BUILTIN_DEV_RELEASE_PUBLIC_KEY = "ae7923d7e393e8cc17c70bec0c1f3ba7cd9b6c19023671813992451b32c53a59";
export const BUILTIN_DEV_RELEASE_KEY_GENERATION = 0;

/**
 * Built-in freshness public key for `dev` releases ONLY (DI6).
 * Strictly separate from `BUILTIN_FRESHNESS_PUBLIC_KEY` so the `dev-release` workflow never has
 * access to the key that signs `stable` and `beta` `fresh.json`.
 */
export const BUILTIN_DEV_FRESHNESS_PUBLIC_KEY = "2fdbae4919e5a887100391bff5148a0f5108589df1e1ddcdcd21e0c4e2fe630e";
export const BUILTIN_DEV_FRESHNESS_KEY_GENERATION = 0;

export interface TrustRoots {
  /** Release signing public key for this binary's channel (`release` for stable/beta, `dev` for dev). */
  release: string;
  /** Generation of `release` (rotations are only accepted with strictly higher generation, preventing downgrade). */
  releaseGeneration?: number;
  /** Freshness signing public key (signs `fresh.json` only; never trusted for `release.json`). */
  freshness: string;
  /** Generation of `freshness` (rotations are only accepted with strictly higher generation). */
  freshnessGeneration?: number;
  /** Offline root rotation key (signs only key-rotation statements naming a new release/freshness/dev key). */
  offline: string;
}

/** DI6, DI7: returns the three public keys and their built-in generations trusted by a binary of `channel`. */
export function trustRootsForChannel(channel: ReleaseChannel): TrustRoots {
  return {
    release: channel === "dev" ? BUILTIN_DEV_RELEASE_PUBLIC_KEY : BUILTIN_RELEASE_PUBLIC_KEY,
    releaseGeneration: channel === "dev" ? BUILTIN_DEV_RELEASE_KEY_GENERATION : BUILTIN_RELEASE_KEY_GENERATION,
    freshness: channel === "dev" ? BUILTIN_DEV_FRESHNESS_PUBLIC_KEY : BUILTIN_FRESHNESS_PUBLIC_KEY,
    freshnessGeneration: channel === "dev" ? BUILTIN_DEV_FRESHNESS_KEY_GENERATION : BUILTIN_FRESHNESS_KEY_GENERATION,
    offline: BUILTIN_OFFLINE_PUBLIC_KEY,
  };
}

/** Decodes a strict 64-hex-character (32-byte) Ed25519 public key into a `KeyObject`, or throws `release.unsigned`. */
export function parseEd25519PublicKey(hex: string, label = "public key"): KeyObject {
  const normalized = hex.trim().toLowerCase();
  if (!ED25519_KEY_HEX_RE.test(normalized)) {
    throw new CliError("release.unsigned", `malformed or unconfigured Ed25519 ${label}`, { exitCode: EXIT_FAIL });
  }
  const raw = Buffer.from(normalized, "hex");
  try {
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
  } catch (error) {
    throw new CliError("release.unsigned", `invalid Ed25519 ${label}`, { exitCode: EXIT_FAIL, cause: error });
  }
}

/** Decodes a 64-hex-character (32-byte raw seed) or PKCS#8 PEM Ed25519 private key into a `KeyObject`. */
export function parseEd25519PrivateKey(input: string, label = "private key"): KeyObject {
  const trimmed = input.trim();
  if (trimmed.startsWith("-----BEGIN ")) {
    try {
      const key = createPrivateKey(trimmed);
      if (key.asymmetricKeyType !== "ed25519") {
        throw new CliError("release.unsigned", `${label} is not an Ed25519 key`, { exitCode: EXIT_FAIL });
      }
      return key;
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("release.unsigned", `invalid Ed25519 PEM ${label}`, { exitCode: EXIT_FAIL, cause: error });
    }
  }
  const normalized = trimmed.toLowerCase();
  if (!ED25519_KEY_HEX_RE.test(normalized)) {
    throw new CliError("release.unsigned", `malformed Ed25519 ${label}`, { exitCode: EXIT_FAIL });
  }
  const raw = Buffer.from(normalized, "hex");
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
}

/** Extracts the raw 32-byte hex public key from an Ed25519 `KeyObject`. */
export function ed25519PublicKeyToHex(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  if (der.length !== ED25519_SPKI_PREFIX.length + 32 || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new CliError("release.unsigned", "not an Ed25519 public key", { exitCode: EXIT_FAIL });
  }
  return der.subarray(ED25519_SPKI_PREFIX.length).toString("hex");
}

/** Extracts the raw 32-byte hex private seed from an Ed25519 `KeyObject`. */
export function ed25519PrivateKeyToHex(key: KeyObject): string {
  const der = key.export({ format: "der", type: "pkcs8" });
  if (der.length !== ED25519_PKCS8_PREFIX.length + 32 || !der.subarray(0, ED25519_PKCS8_PREFIX.length).equals(ED25519_PKCS8_PREFIX)) {
    throw new CliError("release.unsigned", "not an Ed25519 private key", { exitCode: EXIT_FAIL });
  }
  return der.subarray(ED25519_PKCS8_PREFIX.length).toString("hex");
}

/** Generates a fresh ephemeral Ed25519 keypair (strictly for tests; never used to create real release keys). */
export function generateTestKeyPair(): { publicHex: string; privateHex: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicHex: ed25519PublicKeyToHex(publicKey),
    privateHex: ed25519PrivateKeyToHex(privateKey),
  };
}

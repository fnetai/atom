#!/usr/bin/env bun
// DI6, DI7: generates the five Ed25519 signing keypairs needed for avioos releases into a
// private 0700 directory (each private key file written exclusively with mode 0600).
//
// Usage: bun scripts/release/make-keys.ts <folder>
//
// Security:
// - Refuses if <folder> already exists and is non-empty, or if <folder> is a symlink or non-directory.
// - Never prints any private key to stdout or stderr; prints only the five public keys and next steps.
// - Uses only Bun and Node built-in modules (`node:crypto`, `node:fs`, `node:path`).

import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";

const KEY_SPECS = [
  { id: "release", file: "release.key", constant: "BUILTIN_RELEASE_PUBLIC_KEY", secret: "AVIOOS_RELEASE_SIGNING_KEY", env: "release" },
  { id: "freshness", file: "freshness.key", constant: "BUILTIN_FRESHNESS_PUBLIC_KEY", secret: "AVIOOS_FRESHNESS_SIGNING_KEY", env: "release + freshness" },
  { id: "dev", file: "dev.key", constant: "BUILTIN_DEV_RELEASE_PUBLIC_KEY", secret: "AVIOOS_DEV_SIGNING_KEY", env: "dev-release" },
  { id: "devFreshness", file: "dev-freshness.key", constant: "BUILTIN_DEV_FRESHNESS_PUBLIC_KEY", secret: "AVIOOS_DEV_FRESHNESS_SIGNING_KEY", env: "dev-release" },
  { id: "offline", file: "offline.key", constant: "BUILTIN_OFFLINE_PUBLIC_KEY", secret: null, env: "OFFLINE ONLY (never upload to GitHub)" },
] as const;

export interface GeneratedKeySummary {
  folder: string;
  publicKeys: {
    release: string;
    freshness: string;
    dev: string;
    devFreshness: string;
    offline: string;
  };
  files: string[];
}

function generateRawEd25519Hex(): { publicHex: string; privateHex: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const publicHex = spki.subarray(spki.length - 32).toString("hex");
  const privateHex = pkcs8.subarray(pkcs8.length - 32).toString("hex");
  return { publicHex, privateHex };
}

function writeSecretFileExclusive(path: string, content: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, "wx", 0o600);
    writeSync(fd, content, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(path, 0o600);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure on cleanup.
      }
    }
    rmSync(path, { force: true });
    throw error;
  }
}

/**
 * Generates the five Ed25519 signing keys into `folder` (0700) with 0600 private key files.
 * Throws if `folder` is a symlink, not a directory, owned by another user, or already non-empty.
 */
export function makeReleaseKeys(folder: string): GeneratedKeySummary {
  if (typeof folder !== "string" || folder.trim() === "") {
    throw new Error("usage: bun scripts/release/make-keys.ts <folder>");
  }
  const target = resolve(folder);
  let existed = false;
  try {
    const st = lstatSync(target);
    existed = true;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing to write keys: ${target} already exists and is not a real directory`);
    }
    if (process.getuid && st.uid !== process.getuid()) {
      throw new Error(`refusing to write keys: ${target} belongs to another user`);
    }
    if (readdirSync(target).length > 0) {
      throw new Error(`refusing to write keys: ${target} is not empty`);
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }

  if (!existed) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
  }
  const dirStat = lstatSync(target);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`refusing to write keys: ${target} is not a real directory`);
  }
  chmodSync(target, 0o700);

  const publicKeys: Record<string, string> = {};
  const files: string[] = [];

  for (const spec of KEY_SPECS) {
    const { publicHex, privateHex } = generateRawEd25519Hex();
    const outPath = join(target, spec.file);
    writeSecretFileExclusive(outPath, `${privateHex}\n`);
    publicKeys[spec.id] = publicHex;
    files.push(outPath);
  }

  return {
    folder: target,
    publicKeys: {
      release: publicKeys.release!,
      freshness: publicKeys.freshness!,
      dev: publicKeys.dev!,
      devFreshness: publicKeys.devFreshness!,
      offline: publicKeys.offline!,
    },
    files,
  };
}

function formatSummary(res: GeneratedKeySummary): string {
  const lines = [
    `Generated 5 Ed25519 signing keys in ${res.folder} (mode 0700; each *.key file mode 0600).`,
    `Private keys were written to disk only and are NEVER printed here.`,
    ``,
    `Public keys for src/cli/keys.ts:`,
    `  export const BUILTIN_RELEASE_PUBLIC_KEY = "${res.publicKeys.release}";`,
    `  export const BUILTIN_FRESHNESS_PUBLIC_KEY = "${res.publicKeys.freshness}";`,
    `  export const BUILTIN_OFFLINE_PUBLIC_KEY = "${res.publicKeys.offline}";`,
    `  export const BUILTIN_DEV_RELEASE_PUBLIC_KEY = "${res.publicKeys.dev}";`,
    `  export const BUILTIN_DEV_FRESHNESS_PUBLIC_KEY = "${res.publicKeys.devFreshness}";`,
    ``,
    `Next steps (see .justai/expert/how/set-up-releases.md):`,
    `  1. Move offline.key to offline cold storage (NEVER upload offline.key to GitHub).`,
    `  2. Create the GitHub environments (release, freshness, dev-release) and upload each secret.`,
    `  3. Export your Apple Developer ID certificate (.p12) and App Store Connect API key (.p8) into the release environment.`,
    `  4. Open a PR placing the five public keys above into src/cli/keys.ts (and the release key into README.md).`,
    `  5. Enable RELEASE_ENABLED, DEV_RELEASE_ENABLED, and FRESHNESS_ENABLED repository variables.`,
    `  6. Securely delete temporary local copies of the uploaded keys once backed up.`,
  ];
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] === "--help" || args[0] === "-h") {
    console.error("Usage: bun scripts/release/make-keys.ts <folder>");
    process.exit(2);
  }
  try {
    const res = makeReleaseKeys(args[0]!);
    process.stdout.write(formatSummary(res));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

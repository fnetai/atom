// CL11, CL14, CL16: settings and fail-closed credential wall for `avioos runner`.
// Ignores baked container defaults (`AVIOOS_STORE=/data/atom.db`, `AVIOOS_FILES=/data/files`),
// never opens `/data`, and refuses to start (`settings.invalid`) if any database URL/file,
// installation key, S3 credential, or workload-identity setting is present in the environment.

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { AtomError } from "../../../contract/model";
import { isPostgresUrl } from "../../kernel/pg-url";
import { FLOWS, FLOW_SECONDS, FLOW_SECONDS_AT_MOST, readSecretFile } from "../settings";
import { SHUTDOWN_SECONDS, SHUTDOWN_SECONDS_AT_MOST } from "../shutdown";
import { isObjectFilesUrl } from "../registry/files/object";
import { parseRunnerSecretHex, RUNNER_ID_RE } from "./protocol";

export const RUNNER_PORT = 4281;

export interface RunnerSettings {
  listen: string[];
  listenDefault: boolean;
  port: number;
  secret: Buffer;
  flows: number;
  flowSeconds: number;
  shutdownSeconds: number;
  cache: string | null;
  runnerId: string;
}

type Environment = Record<string, string | undefined>;

function invalid(name: string, why: string, cause?: unknown): AtomError {
  return new AtomError("settings.invalid", `${name}: ${why}`, cause);
}

function yesOrNo(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const v = value.trim().toLowerCase();
  if (v === "yes" || v === "true" || v === "1") return true;
  if (v === "no" || v === "false" || v === "0") return false;
  throw invalid(name, "must be yes or no");
}

function whole(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const s = raw.trim();
  if (!/^\d+$/.test(s)) throw invalid(name, "must be a whole number");
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw invalid(name, `must be between ${min} and ${max}`);
  }
  return n;
}

function readListen(raw: string | undefined): { listen: string[]; listenDefault: boolean } {
  if (raw === undefined || raw.trim() === "") {
    return { listen: ["127.0.0.1", "::1"], listenDefault: true };
  }
  const parts = raw
    .split(",")
    .map(s => s.trim())
    .filter(s => s !== "");
  if (parts.length === 0) throw invalid("AVIOOS_RUNNER_LISTEN", "must list at least one IP address");
  for (const addr of parts) {
    if (isIP(addr) === 0) {
      throw invalid("AVIOOS_RUNNER_LISTEN", "must be IP addresses, never DNS names");
    }
  }
  return { listen: parts, listenDefault: false };
}

function readCacheDir(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === "") return null;
  const s = raw.trim();
  if (s.includes("\u0000") || s.includes("://")) {
    throw invalid("AVIOOS_CACHE", "must be a local directory path");
  }
  const full = resolve(s);
  let st;
  try {
    st = lstatSync(full);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      mkdirSync(full, { recursive: true, mode: 0o700 });
      chmodSync(full, 0o700);
      return full;
    }
    throw invalid("AVIOOS_CACHE", "cannot be inspected", error);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw invalid("AVIOOS_CACHE", "must be a real directory");
  }
  const euid = process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
  if (euid !== null && st.uid !== euid) {
    throw invalid("AVIOOS_CACHE", "must be owned by the current user");
  }
  if ((st.mode & 0o077) !== 0) {
    throw invalid("AVIOOS_CACHE", "must not be readable or writable by others (0700)");
  }
  return full;
}

/**
 * CL11: enforces the runner credential wall — scrubs and refuses any real database URL/file,
 * installation key, S3 credential, or workload-identity setting in `env`, while ignoring the
 * container image's baked default local `/data` paths (`AVIOOS_STORE=/data/atom.db`, `AVIOOS_FILES=/data/files`).
 */
export function readRunnerSettings(env: Environment = process.env): RunnerSettings {
  // Always scrub inline secrets from env regardless of validation outcome (A37, CL11, CL16).
  const rawRunnerSecret = env.AVIOOS_RUNNER_SECRET;
  const rawKey = env.AVIOOS_KEY;
  const rawLegacyKey = env.ATOM_KEY;
  const rawS3AccessKeyId = env.AVIOOS_S3_ACCESS_KEY_ID;
  const rawS3SecretAccessKey = env.AVIOOS_S3_SECRET_ACCESS_KEY;
  const rawStore = env.AVIOOS_STORE;
  const rawStoreFile = env.AVIOOS_STORE_FILE;
  const rawKeyFile = env.AVIOOS_KEY_FILE;
  const rawFiles = env.AVIOOS_FILES;
  const rawFilesAuth = env.AVIOOS_FILES_AUTH;
  const rawFilesTokenUrl = env.AVIOOS_FILES_TOKEN_URL;
  const rawFilesTokenHeader = env.AVIOOS_FILES_TOKEN_HEADER;

  delete env.AVIOOS_RUNNER_SECRET;
  delete env.AVIOOS_KEY;
  delete env.ATOM_KEY;
  delete env.AVIOOS_S3_ACCESS_KEY_ID;
  delete env.AVIOOS_S3_SECRET_ACCESS_KEY;
  delete env.AVIOOS_FILES_TOKEN_HEADER;

  const forbidden: string[] = [];
  if (rawStore !== undefined && rawStore.trim() !== "" && isPostgresUrl(rawStore.trim())) {
    delete env.AVIOOS_STORE;
    forbidden.push("AVIOOS_STORE (postgres)");
  }
  if (rawStoreFile !== undefined && rawStoreFile.trim() !== "") forbidden.push("AVIOOS_STORE_FILE");
  if (rawKey !== undefined && rawKey.trim() !== "") forbidden.push("AVIOOS_KEY");
  if (rawLegacyKey !== undefined && rawLegacyKey.trim() !== "") forbidden.push("ATOM_KEY");
  if (rawKeyFile !== undefined && rawKeyFile.trim() !== "") forbidden.push("AVIOOS_KEY_FILE");
  if (rawS3AccessKeyId !== undefined && rawS3AccessKeyId.trim() !== "") forbidden.push("AVIOOS_S3_ACCESS_KEY_ID");
  if (rawS3SecretAccessKey !== undefined && rawS3SecretAccessKey.trim() !== "") forbidden.push("AVIOOS_S3_SECRET_ACCESS_KEY");
  if (rawFilesTokenUrl !== undefined && rawFilesTokenUrl.trim() !== "") forbidden.push("AVIOOS_FILES_TOKEN_URL");
  if (rawFilesTokenHeader !== undefined && rawFilesTokenHeader.trim() !== "") forbidden.push("AVIOOS_FILES_TOKEN_HEADER");
  if (rawFilesAuth !== undefined && rawFilesAuth.trim() !== "") forbidden.push("AVIOOS_FILES_AUTH");
  if (rawFiles !== undefined && rawFiles.trim() !== "" && isObjectFilesUrl(rawFiles.trim())) {
    forbidden.push("AVIOOS_FILES (object storage)");
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith("AVIOOS_S3_")) {
      const val = env[key];
      delete env[key];
      if (val !== undefined && val.trim() !== "") forbidden.push(key);
    }
  }
  if (forbidden.length > 0) {
    throw invalid(
      "runner",
      `refusing to start with Atom store, key, or storage settings attached: ${[...new Set(forbidden)].sort().join(", ")}`,
    );
  }

  const keyInEnvironment = yesOrNo(env.AVIOOS_KEY_IN_ENVIRONMENT, true, "AVIOOS_KEY_IN_ENVIRONMENT");
  if (!keyInEnvironment && rawRunnerSecret !== undefined && rawRunnerSecret.trim() !== "") {
    throw invalid("AVIOOS_RUNNER_SECRET", "is not allowed in the environment when AVIOOS_KEY_IN_ENVIRONMENT is no; use AVIOOS_RUNNER_SECRET_FILE");
  }

  let secret: Buffer;
  const secretFile = env.AVIOOS_RUNNER_SECRET_FILE?.trim();
  if (secretFile !== undefined && secretFile !== "") {
    if (secretFile.includes("\u0000")) throw invalid("AVIOOS_RUNNER_SECRET_FILE", "invalid path");
    secret = parseRunnerSecretHex(readSecretFile(resolve(secretFile), "AVIOOS_RUNNER_SECRET_FILE"), "AVIOOS_RUNNER_SECRET_FILE");
  } else if (rawRunnerSecret !== undefined && rawRunnerSecret.trim() !== "") {
    secret = parseRunnerSecretHex(rawRunnerSecret, "AVIOOS_RUNNER_SECRET");
  } else {
    throw invalid("AVIOOS_RUNNER_SECRET_FILE", "or AVIOOS_RUNNER_SECRET is required for avioos runner");
  }

  const { listen, listenDefault } = readListen(env.AVIOOS_RUNNER_LISTEN);
  const port = whole(env.AVIOOS_RUNNER_PORT, "AVIOOS_RUNNER_PORT", RUNNER_PORT, 0, 65535);
  const flows = whole(env.AVIOOS_FLOWS, "AVIOOS_FLOWS", FLOWS, 1, 256);
  const flowSeconds = whole(env.AVIOOS_FLOW_SECONDS, "AVIOOS_FLOW_SECONDS", FLOW_SECONDS, 1, FLOW_SECONDS_AT_MOST);
  const shutdownSeconds = whole(env.AVIOOS_SHUTDOWN_SECONDS, "AVIOOS_SHUTDOWN_SECONDS", SHUTDOWN_SECONDS, 1, SHUTDOWN_SECONDS_AT_MOST);
  const cache = readCacheDir(env.AVIOOS_CACHE);

  const rawId = env.AVIOOS_REPLICA_ID?.trim();
  let runnerId: string;
  if (rawId !== undefined && rawId !== "") {
    if (!RUNNER_ID_RE.test(rawId)) {
      throw invalid("AVIOOS_REPLICA_ID", "must be 1 to 56 safe ASCII characters (letters, digits, '.', '_', '-')");
    }
    runnerId = rawId;
  } else {
    runnerId = `r-${randomBytes(6).toString("hex")}`;
  }

  return {
    listen,
    listenDefault,
    port,
    secret,
    flows,
    flowSeconds,
    shutdownSeconds,
    cache,
    runnerId,
  };
}

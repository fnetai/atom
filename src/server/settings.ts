// The start settings: what decides how Atom is reached (A47). Read once, when Atom starts,
// from its environment or from a file of its owner; never from the store, and no request
// changes them. See .justai/expert/how-do-i-start-atom.md for each of them.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { AtomError } from "../../contract/model";
import { hasPostgresCredentials, isPostgresUrl, parsePostgresUrl } from "../kernel/pg-url";
import { isValidReplicaId } from "./activity/process-state";
import { isPattern, withoutPort } from "./gateway/names";
import { PROFILE_NAME_RE } from "./keychain";
import { isLoopbackIp, parseFrontCidr } from "./network";
import { parseFlowRunnerUrl, parseRunnerSecretHex } from "./runner/protocol";
import {
  isHttpsFilesUrl,
  isObjectFilesUrl,
  isS3FilesUrl,
  parseHttpsFilesUrl,
  parseS3Endpoint,
  parseS3FilesUrl,
  parseTokenHeader,
  parseTokenUrl,
  type ParsedTokenHeader,
} from "./registry/files/object";

/** Where Atom listens when nothing else is said. */
export const DEFAULT_PORT = 4280;

/** A41: this machine, and nothing else. */
export const LOOPBACK = ["127.0.0.1", "::1"] as const;

export interface StartSettings {
  /** The store file, as an absolute path, or `:memory:`. */
  store: string;
  /** 0 asks the system for a free port. */
  port: number;
  /** The addresses Atom listens on. */
  listen: string[];
  /** Whether `listen` is what Atom takes when nothing is said: both loopback addresses. */
  listenDefault: boolean;
  /** Names Atom answers in `Host` beside the loopback ones (A41), as `Host` carries them. */
  hosts: string[];
  /** A40: the certificate and its key, as files. */
  tls: { cert: string; key: string } | null;
  /** A37: where the key of the installation is kept; null for a store in memory or macOS keychain. */
  keyFile: string | null;
  /** DI3: macOS login keychain account (`avioos` service) when `key_file` is `keychain:<profile>`; null otherwise. */
  keychain: string | null;
  /** A37: the key given in the environment, as 64 hex digits; taken out of the environment once read. */
  key: string | null;
  /**
   * A45: the key was replaced on purpose, for this one start of this one store: the first
   * 16 hex digits of the fingerprint the store has (which the refusal shows), or `none`
   * for a store that has none. A value left behind names a store that is no longer there.
   */
  keyReplaced: string | null;
  /** A55: the administrator let back in from this machine, said for one start. */
  recover: string | null;
  /** A43: plain `http` from other machines is answered. */
  plainHttp: boolean;
  /** A43: the addresses of the front server, the only ones whose forwarded headers count. */
  front: string[];
  /** A42: Atom's own origin; null means the default, which needs the port. */
  origin: string | null;
  /** W13: the other origins that may read answers. */
  origins: string[];
  /** G21: the folder of the registry's archives; null for a store in memory, which keeps them in memory. */
  files: string | null;
  /** G19: the longest archive, in bytes. */
  filesLimit: number;
  /** G18: the most an archive unpacks to, in bytes. */
  filesUnpackedLimit: number;
  /** G21: the room the disk of the archives has to have left for an upload to be taken, in bytes. */
  filesFree: number;
  /** GW2: the names the gateway may answer: names, and `*.<name>` for every name that is one label more. */
  gatewayHosts: string[];
  /** GW12: all that the gateway keeps unpacked together, in bytes. */
  gatewayUnpackedLimit: number;
  /** F6: how many processes of flows Atom keeps. */
  flows: number;
  /** F10: how long a run may take, in seconds. */
  flowSeconds: number;
  /** RN14: how many runs that wait are kept at most. */
  runs: number;
  /** RN13: how many days a run lives at most. */
  runDays: number;
  /** DI8: Unix domain socket path for local CLI access; null when unset. */
  socket: string | null;
  /** DI5: directory for daily rotated logs (`YYYY-MM-DD.log`, 7 kept); null when unset. */
  logs: string | null;
  /** DI9, DI12: whether daily installation update checks are enabled (`AVIOOS_UPDATES`). */
  updates: boolean;
  /** DI12: whether `AVIOOS_KEY` (and inline credential env vars) in the environment is accepted (`AVIOOS_KEY_IN_ENVIRONMENT`). */
  keyInEnvironment: boolean;
  /** A47, OW12: the profile's name (when started by a profile), used for non-`default` passkey display names; null otherwise. */
  profileName: string | null;
  /** AG15: local SQLite profile directory (dirname of `AVIOOS_SETTINGS` when `profileName` is set); null for PG/memory/unprofiled starts. */
  profileDir: string | null;
  /** CL5: explicit one-shot pre-upgrade copy acknowledgement for PostgreSQL format upgrades (env-only, `AVIOOS_UPGRADE_COPY`). */
  upgradeCopy: number | null;
  /** CL5: maximum seconds to wait for PostgreSQL's startup upgrade advisory lock (`1..3600`, default `300`, `AVIOOS_UPGRADE_SECONDS`). */
  upgradeSeconds: number;
  /** CL14: maximum seconds to drain in-flight HTTP requests on `SIGTERM`/`SIGINT` (`1..300`, default `25`, `AVIOOS_SHUTDOWN_SECONDS`). */
  shutdownSeconds: number;
  /** CL10, CL16: optional opaque replica label (`1..64` safe ASCII, `AVIOOS_REPLICA_ID`). */
  replicaId: string | null;
  /** CL8, CL9, CL16: optional local container/pod cache directory (`0700`, `AVIOOS_CACHE`; required for object storage). */
  cache: string | null;
  /** CL8: S3-compatible object storage configuration when `files` is `s3://...`; null otherwise. */
  s3: { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string } | null;
  /** CL8: workload-identity HTTPS object storage configuration when `files` is `https://...`; null otherwise. */
  workloadIdentity: { tokenUrl: string; tokenHeader: ParsedTokenHeader | null } | null;
  /** CL11, CL16: isolated `avioos runner` endpoint and 32-byte shared secret when `AVIOOS_FLOW_RUNNER` is set; null otherwise. */
  flowRunner: { url: string; secret: Buffer } | null;
  /** SM11, A47: optional embedding model locked by start settings (no HTTP request may change or disable it). */
  meaning: MeaningStartSetting | null;
  /** SM10, A47: optional RAM cap override in bytes for `VectorIndex` (`AVIOOS_MEANING_RAM_MB`). */
  meaningRamBytes: number | null;
}

export interface MeaningStartSetting {
  readonly protocol: "ollama" | "openai";
  readonly url: string;
  readonly model: string;
  readonly apiKey: string | null;
  readonly allowRemoteHttps: boolean;
}

/** G19, G18, G21: what the archives are held to when nothing is said, in mebibytes. */
export const FILES_LIMIT_MIB = 10;
export const FILES_UNPACKED_LIMIT_MIB = 128;
export const FILES_FREE_MIB = 1024;
/** GW12: all that the gateway keeps unpacked when nothing is said, in mebibytes. */
export const GATEWAY_UNPACKED_LIMIT_MIB = 1024;
/** F6, F10: the processes of flows Atom keeps, and the seconds a run may take, when nothing is said. */
export const FLOWS = 8;
export const FLOW_SECONDS = 30;
/** F10: the longest a run may be let take: four minutes. The server keeps a connection for 255 seconds at most, and what comes before a run takes some of them. */
export const FLOW_SECONDS_AT_MOST = 240;
/** RN13, RN14: the runs that wait Atom keeps, and the days one lives, when nothing is said. */
export const RUNS = 10_000;
export const RUN_DAYS = 30;
/** CL5: startup upgrade lock wait timeout in seconds (1..3600, default 300). */
export const UPGRADE_SECONDS = 300;
export const UPGRADE_SECONDS_AT_MOST = 3600;
/** CL14: graceful shutdown drain timeout in seconds (1..300, default 25). */
export const SHUTDOWN_SECONDS = 25;
export const SHUTDOWN_SECONDS_AT_MOST = 300;
const SECRET_FILE_MAX_BYTES = 64 * 1024;
const MIB = 1024 * 1024;

type Environment = Record<string, string | undefined>;

/** What the file of settings may name, and how. The key itself and a replaced key are not kept in a file (A47). */
const IN_FILE = [
  "store",
  "store_file",
  "port",
  "listen",
  "hosts",
  "cert",
  "cert_key",
  "key_file",
  "plain_http",
  "front",
  "origin",
  "origins",
  "files",
  "files_limit",
  "files_unpacked_limit",
  "files_free",
  "gateway_hosts",
  "gateway_unpacked_limit",
  "flows",
  "flow_seconds",
  "runs",
  "run_days",
  "socket",
  "logs",
  "updates",
  "key_in_environment",
  "profile_name",
  "upgrade_seconds",
  "shutdown_seconds",
  "replica_id",
  "cache",
  "files_auth",
  "files_token_url",
  "files_token_header",
  "s3_endpoint",
  "s3_region",
  "s3_credentials_file",
  "flow_runner",
  "runner_secret_file",
  "meaning_protocol",
  "meaning_url",
  "meaning_model",
  "meaning_api_key_file",
  "meaning_allow_remote_https",
  "meaning_ram_mb",
] as const;
type InFile = (typeof IN_FILE)[number];

/** The environment's name for each setting a file may hold too (DI2). */
const IN_ENVIRONMENT: Record<InFile, string> = {
  store: "AVIOOS_STORE",
  store_file: "AVIOOS_STORE_FILE",
  port: "AVIOOS_PORT",
  listen: "AVIOOS_LISTEN",
  hosts: "AVIOOS_HOSTS",
  cert: "AVIOOS_CERT",
  cert_key: "AVIOOS_CERT_KEY",
  key_file: "AVIOOS_KEY_FILE",
  plain_http: "AVIOOS_PLAIN_HTTP",
  front: "AVIOOS_FRONT",
  origin: "AVIOOS_ORIGIN",
  origins: "AVIOOS_ORIGINS",
  files: "AVIOOS_FILES",
  files_limit: "AVIOOS_FILES_LIMIT",
  files_unpacked_limit: "AVIOOS_FILES_UNPACKED_LIMIT",
  files_free: "AVIOOS_FILES_FREE",
  gateway_hosts: "AVIOOS_GATEWAY_HOSTS",
  gateway_unpacked_limit: "AVIOOS_GATEWAY_UNPACKED_LIMIT",
  flows: "AVIOOS_FLOWS",
  flow_seconds: "AVIOOS_FLOW_SECONDS",
  runs: "AVIOOS_RUNS",
  run_days: "AVIOOS_RUN_DAYS",
  socket: "AVIOOS_SOCKET",
  logs: "AVIOOS_LOGS",
  updates: "AVIOOS_UPDATES",
  key_in_environment: "AVIOOS_KEY_IN_ENVIRONMENT",
  profile_name: "AVIOOS_PROFILE_NAME",
  upgrade_seconds: "AVIOOS_UPGRADE_SECONDS",
  shutdown_seconds: "AVIOOS_SHUTDOWN_SECONDS",
  replica_id: "AVIOOS_REPLICA_ID",
  cache: "AVIOOS_CACHE",
  files_auth: "AVIOOS_FILES_AUTH",
  files_token_url: "AVIOOS_FILES_TOKEN_URL",
  files_token_header: "AVIOOS_FILES_TOKEN_HEADER",
  s3_endpoint: "AVIOOS_S3_ENDPOINT",
  s3_region: "AVIOOS_S3_REGION",
  s3_credentials_file: "AVIOOS_S3_CREDENTIALS_FILE",
  flow_runner: "AVIOOS_FLOW_RUNNER",
  runner_secret_file: "AVIOOS_RUNNER_SECRET_FILE",
  meaning_protocol: "AVIOOS_MEANING_PROTOCOL",
  meaning_url: "AVIOOS_MEANING_URL",
  meaning_model: "AVIOOS_MEANING_MODEL",
  meaning_api_key_file: "AVIOOS_MEANING_API_KEY_FILE",
  meaning_allow_remote_https: "AVIOOS_MEANING_ALLOW_REMOTE_HTTPS",
  meaning_ram_mb: "AVIOOS_MEANING_RAM_MB",
};

/**
 * DI2: old `ATOM_*` setting names from A47, A37, A45, and A55. Any of these present in the
 * environment stops Atom with `settings.invalid` naming each old name and its `AVIOOS_` replacement
 * (never any value). Other `ATOM_*` names (oracle, contend, bench) are not looked at.
 */
export const OLD_SETTINGS_ENV: Readonly<Record<string, string>> = {
  ATOM_SETTINGS: "AVIOOS_SETTINGS",
  ATOM_KEY: "AVIOOS_KEY",
  ATOM_KEY_REPLACED: "AVIOOS_KEY_REPLACED",
  ATOM_RECOVER: "AVIOOS_RECOVER",
  ATOM_STORE: "AVIOOS_STORE",
  ATOM_PORT: "AVIOOS_PORT",
  ATOM_LISTEN: "AVIOOS_LISTEN",
  ATOM_HOSTS: "AVIOOS_HOSTS",
  ATOM_CERT: "AVIOOS_CERT",
  ATOM_CERT_KEY: "AVIOOS_CERT_KEY",
  ATOM_KEY_FILE: "AVIOOS_KEY_FILE",
  ATOM_PLAIN_HTTP: "AVIOOS_PLAIN_HTTP",
  ATOM_FRONT: "AVIOOS_FRONT",
  ATOM_ORIGIN: "AVIOOS_ORIGIN",
  ATOM_ORIGINS: "AVIOOS_ORIGINS",
  ATOM_FILES: "AVIOOS_FILES",
  ATOM_FILES_LIMIT: "AVIOOS_FILES_LIMIT",
  ATOM_FILES_UNPACKED_LIMIT: "AVIOOS_FILES_UNPACKED_LIMIT",
  ATOM_FILES_FREE: "AVIOOS_FILES_FREE",
  ATOM_GATEWAY_HOSTS: "AVIOOS_GATEWAY_HOSTS",
  ATOM_GATEWAY_UNPACKED_LIMIT: "AVIOOS_GATEWAY_UNPACKED_LIMIT",
  ATOM_FLOWS: "AVIOOS_FLOWS",
  ATOM_FLOW_SECONDS: "AVIOOS_FLOW_SECONDS",
  ATOM_RUNS: "AVIOOS_RUNS",
  ATOM_RUN_DAYS: "AVIOOS_RUN_DAYS",
};

/**
 * A47, DI2. Reads the start settings from `env` and from the file `AVIOOS_SETTINGS` names; what
 * the environment says wins. `AVIOOS_KEY` (and any old `ATOM_KEY`) is taken out of `env` once it
 * is read (A37, DI2). A setting that cannot be is `settings.invalid`, with what was wrong.
 */
export function readSettings(env: Environment = process.env, options: { platform?: NodeJS.Platform } = {}): StartSettings {
  // A37, DI2: out of the environment Atom gives to what it starts. Bun.spawn without `env` still
  // passes on the environment the process was started with, so everything Atom starts is
  // given its environment explicitly.
  const key = env.AVIOOS_KEY;
  delete env.AVIOOS_KEY;
  const hadOldKey = env.ATOM_KEY !== undefined;
  delete env.ATOM_KEY;
  // CL1, CL16, A37: capture and strip PostgreSQL store URLs and inline S3 secret keys from `env` immediately.
  const rawEnvStore = env.AVIOOS_STORE;
  if (typeof rawEnvStore === "string" && isPostgresUrl(rawEnvStore.trim())) {
    delete env.AVIOOS_STORE;
  }
  const rawEnvS3AccessKeyId = env.AVIOOS_S3_ACCESS_KEY_ID;
  delete env.AVIOOS_S3_ACCESS_KEY_ID;
  const rawEnvS3SecretAccessKey = env.AVIOOS_S3_SECRET_ACCESS_KEY;
  delete env.AVIOOS_S3_SECRET_ACCESS_KEY;
  const rawEnvRunnerSecret = env.AVIOOS_RUNNER_SECRET;
  delete env.AVIOOS_RUNNER_SECRET;
  const rawEnvMeaningApiKey = env.AVIOOS_MEANING_API_KEY;
  delete env.AVIOOS_MEANING_API_KEY;

  // DI2: refuse any old ATOM_ start setting by name alone, never its value.
  const oldFound: string[] = [];
  for (const [oldName, replacement] of Object.entries(OLD_SETTINGS_ENV)) {
    const present = oldName === "ATOM_KEY" ? hadOldKey : env[oldName] !== undefined;
    if (present) oldFound.push(`${oldName} (use ${replacement})`);
  }
  if (oldFound.length > 0) {
    throw new AtomError("settings.invalid", `old settings are no longer read: ${oldFound.join(", ")}`);
  }

  const file = env.AVIOOS_SETTINGS ? readFile(env.AVIOOS_SETTINGS) : {};
  const said = (name: InFile): unknown => {
    const fromEnvironment = name === "store" ? rawEnvStore : env[IN_ENVIRONMENT[name]];
    return fromEnvironment !== undefined && fromEnvironment !== "" ? fromEnvironment : file[name];
  };

  const keyInEnvironment = yesOrNo(said("key_in_environment") ?? true, "key_in_environment");
  if (!keyInEnvironment && key !== undefined && key !== "") {
    throw invalid("AVIOOS_KEY", "is not allowed when key_in_environment (AVIOOS_KEY_IN_ENVIRONMENT) is no");
  }
  if (!keyInEnvironment && rawEnvS3SecretAccessKey !== undefined && rawEnvS3SecretAccessKey !== "") {
    throw invalid("AVIOOS_S3_SECRET_ACCESS_KEY", "is not allowed when key_in_environment (AVIOOS_KEY_IN_ENVIRONMENT) is no; use s3_credentials_file (AVIOOS_S3_CREDENTIALS_FILE)");
  }
  if (!keyInEnvironment && rawEnvRunnerSecret !== undefined && rawEnvRunnerSecret !== "") {
    throw invalid("AVIOOS_RUNNER_SECRET", "is not allowed when key_in_environment (AVIOOS_KEY_IN_ENVIRONMENT) is no; use runner_secret_file (AVIOOS_RUNNER_SECRET_FILE)");
  }
  if (!keyInEnvironment && rawEnvMeaningApiKey !== undefined && rawEnvMeaningApiKey !== "") {
    throw invalid("AVIOOS_MEANING_API_KEY", "is not allowed when key_in_environment (AVIOOS_KEY_IN_ENVIRONMENT) is no; use meaning_api_key_file (AVIOOS_MEANING_API_KEY_FILE)");
  }

  // A47, CL16: raw credentials are never accepted in AVIOOS_SETTINGS JSON (even if overridden by env/store_file).
  if (typeof file.store === "string" && isPostgresUrl(file.store.trim()) && hasPostgresCredentials(file.store.trim())) {
    throw invalid("store", "with embedded credentials is not allowed in AVIOOS_SETTINGS; use store_file (AVIOOS_STORE_FILE)");
  }

  // CL1, CL16: `AVIOOS_STORE_FILE` (`store_file`) overrides container-default `AVIOOS_STORE` paths.
  const storeFileSaid = said("store_file");
  let store: string;
  if (storeFileSaid !== undefined) {
    const storeFilePath = readPath(storeFileSaid, "store_file");
    const content = readSecretFile(storeFilePath, "store_file").trim();
    if (content === "") throw invalid("store_file", "is empty");
    store = readStore(content, "store_file");
  } else {
    const envStorePresent = rawEnvStore !== undefined && rawEnvStore !== "";
    if (envStorePresent && isPostgresUrl(rawEnvStore.trim()) && hasPostgresCredentials(rawEnvStore.trim()) && !keyInEnvironment) {
      throw invalid("store", "with embedded credentials is not allowed when key_in_environment (AVIOOS_KEY_IN_ENVIRONMENT) is no; use store_file (AVIOOS_STORE_FILE)");
    }
    store = readStore(said("store"), "store");
  }
  const pgStore = isPostgresUrl(store);
  const port = readPort(said("port"));
  const listenSaid = said("listen");
  const listen = listenSaid === undefined ? [...LOOPBACK] : list(listenSaid, "listen").map(address => readAddress(address, "listen"));
  if (listen.length === 0) throw invalid("listen", "names no address");
  const hosts = list(said("hosts") ?? [], "hosts").map(readHost);
  const tls = readTls(said("cert"), said("cert_key"));
  const plainHttp = yesOrNo(said("plain_http") ?? false, "plain_http");
  const front = list(said("front") ?? [], "front").map(readFrontEntry);
  const origin = said("origin") === undefined ? null : readOrigin(said("origin"), "origin");
  const origins = list(said("origins") ?? [], "origins").map(value => readOrigin(value, "origins"));
  if (origin !== null && origins.includes(origin)) throw invalid("origins", "names Atom's own origin");

  // A43: elsewhere than this machine, only with a certificate, a front server, or when said.
  const elsewhere = listen.filter(address => !isLoopback(address));
  if (elsewhere.length > 0 && tls === null && front.length === 0 && !plainHttp) {
    throw invalid("listen", `${elsewhere.join(", ")} is not this machine: give a certificate, name the front server, or say plain_http`);
  }
  if (elsewhere.length > 0 && origin === null) throw invalid("origin", "is needed when Atom listens elsewhere than this machine");

  // GW2: unsaid, the names under `localhost` where Atom answers this machine only and has no certificate; elsewhere none.
  const gatewaySaid = said("gateway_hosts");
  const gatewayHosts = gatewaySaid === undefined ? (elsewhere.length === 0 && tls === null ? ["*.localhost"] : []) : list(gatewaySaid, "gateway_hosts").map(readGatewayHost);
  const own = ownNames({ hosts, origin, origins });
  const taken = gatewayHosts.find(name => own.includes(name));
  if (taken !== undefined) throw invalid("gateway_hosts", `${JSON.stringify(taken)} is one of Atom's own names, or of an origin that may read its answers`);

  // GW12: all that is unpacked together holds at least four times what one archive may unpack to: a quarter of it, a scope's share, holds any one archive.
  const filesUnpackedLimit = mebibytes(said("files_unpacked_limit"), "files_unpacked_limit", FILES_UNPACKED_LIMIT_MIB, 1, 65_536);
  const gatewayUnpackedLimit = mebibytes(said("gateway_unpacked_limit"), "gateway_unpacked_limit", Math.max(GATEWAY_UNPACKED_LIMIT_MIB, (4 * filesUnpackedLimit) / MIB), 1, 1_048_576);
  if (gatewayUnpackedLimit < 4 * filesUnpackedLimit) throw invalid("gateway_unpacked_limit", "is less than four times what one archive may unpack to (files_unpacked_limit)");

  const keyReplaced = readReplaced(env.AVIOOS_KEY_REPLACED);
  // CL5: explicit one-shot PostgreSQL pre-upgrade copy acknowledgement, env-only.
  const upgradeCopy = readUpgradeCopy(env.AVIOOS_UPGRADE_COPY);
  const upgradeSeconds = whole(said("upgrade_seconds"), "upgrade_seconds", UPGRADE_SECONDS, 1, UPGRADE_SECONDS_AT_MOST);
  const shutdownSeconds = whole(said("shutdown_seconds"), "shutdown_seconds", SHUTDOWN_SECONDS, 1, SHUTDOWN_SECONDS_AT_MOST);
  const replicaIdSaid = said("replica_id");
  const replicaId = replicaIdSaid === undefined ? null : readReplicaId(replicaIdSaid);
  const cacheSaid = said("cache");
  const cache = cacheSaid === undefined ? null : readCacheDir(cacheSaid);
  // A55: said for one start, in the environment only, as a replaced key is (A47).
  const recover = env.AVIOOS_RECOVER === undefined || env.AVIOOS_RECOVER.trim() === "" ? null : env.AVIOOS_RECOVER.trim();
  const keyFileSaid = said("key_file");
  const platform = options.platform ?? process.platform;
  const hasInlineKey = key !== undefined && key !== "";
  let keyFile: string | null;
  let keychain: string | null = null;
  if (keyFileSaid !== undefined) {
    const parsedKey = readKeyLocation(keyFileSaid, platform);
    keyFile = parsedKey.keyFile;
    keychain = parsedKey.keychain;
  } else if (pgStore) {
    // CL16: PostgreSQL stores never compute defaultKeyFile(store); require explicit key_file or AVIOOS_KEY.
    if (!hasInlineKey) {
      throw invalid("key_file", "or AVIOOS_KEY is required when store (AVIOOS_STORE) is PostgreSQL");
    }
    keyFile = null;
  } else {
    keyFile = store === ":memory:" ? null : defaultKeyFile(store, env);
  }
  // G21, CL1, CL8, CL16: local/shared POSIX folder, `s3://...`, `https://...` (workload-identity), or memory.
  const filesSaid = said("files");
  let files: string | null;
  let s3: StartSettings["s3"] = null;
  let workloadIdentity: StartSettings["workloadIdentity"] = null;
  if (filesSaid !== undefined) {
    if (typeof filesSaid === "string" && isObjectFilesUrl(filesSaid.trim())) {
      const trimmedFiles = filesSaid.trim();
      if (cache === null) {
        throw invalid("cache", "is required when files (AVIOOS_FILES) uses object storage");
      }
      if (isS3FilesUrl(trimmedFiles)) {
        parseS3FilesUrl(trimmedFiles);
        const endpointSaid = said("s3_endpoint");
        if (typeof endpointSaid !== "string" || endpointSaid.trim() === "") {
          throw invalid("s3_endpoint", "is required when files (AVIOOS_FILES) is s3://");
        }
        const endpoint = parseS3Endpoint(endpointSaid.trim());
        const regionSaid = said("s3_region");
        if (typeof regionSaid !== "string" || regionSaid.trim() === "" || /[\r\n\u0000\s]/.test(regionSaid.trim())) {
          throw invalid("s3_region", "is required when files (AVIOOS_FILES) is s3://");
        }
        const region = regionSaid.trim();
        const credsFileSaid = said("s3_credentials_file");
        let accessKeyId = "";
        let secretAccessKey = "";
        if (credsFileSaid !== undefined) {
          const credsPath = readPath(credsFileSaid, "s3_credentials_file");
          const parsedCreds = parseS3Credentials(readSecretFile(credsPath, "s3_credentials_file"));
          accessKeyId = parsedCreds.accessKeyId;
          secretAccessKey = parsedCreds.secretAccessKey;
        } else {
          accessKeyId = rawEnvS3AccessKeyId?.trim() ?? "";
          secretAccessKey = rawEnvS3SecretAccessKey?.trim() ?? "";
          if (accessKeyId === "" || secretAccessKey === "") {
            throw invalid("s3_credentials_file", "or AVIOOS_S3_ACCESS_KEY_ID/AVIOOS_S3_SECRET_ACCESS_KEY is required when files (AVIOOS_FILES) is s3://");
          }
          if (/[\r\n\u0000]/.test(accessKeyId) || /[\r\n\u0000]/.test(secretAccessKey)) {
            throw invalid("s3_credentials_file", "S3 credentials contain invalid control characters");
          }
        }
        files = trimmedFiles;
        s3 = { endpoint, region, accessKeyId, secretAccessKey };
      } else if (isHttpsFilesUrl(trimmedFiles)) {
        parseHttpsFilesUrl(trimmedFiles);
        const authSaid = said("files_auth");
        if (authSaid !== "workload-identity") {
          throw invalid("files_auth", "must be \"workload-identity\" when files (AVIOOS_FILES) is https://");
        }
        const tokenUrlSaid = said("files_token_url");
        if (typeof tokenUrlSaid !== "string" || tokenUrlSaid.trim() === "") {
          throw invalid("files_token_url", "is required when files_auth is workload-identity");
        }
        const tokenUrl = parseTokenUrl(tokenUrlSaid.trim());
        const tokenHeaderSaid = said("files_token_header");
        let tokenHeader: ParsedTokenHeader | null = null;
        if (tokenHeaderSaid !== undefined) {
          if (typeof tokenHeaderSaid !== "string" || tokenHeaderSaid.trim() === "") {
            throw invalid("files_token_header", "must be a non-empty `<name>: <value>` header");
          }
          tokenHeader = parseTokenHeader(tokenHeaderSaid);
        }
        files = trimmedFiles;
        workloadIdentity = { tokenUrl, tokenHeader };
      } else {
        throw invalid("files", "is not a supported archive storage URL");
      }
    } else if (typeof filesSaid === "string" && filesSaid.trim().includes("://")) {
      throw invalid("files", "is not a supported archive storage URL");
    } else {
      files = readPath(filesSaid, "files");
    }
  } else {
    files = store === ":memory:" || pgStore ? null : `${store}.files`;
  }
  const socketSaid = said("socket");
  const socket = socketSaid === undefined ? null : readSocket(socketSaid, platform);
  const logsSaid = said("logs");
  const logs = logsSaid === undefined ? null : readLogsDir(logsSaid);
  const updates = yesOrNo(said("updates") ?? true, "updates");
  const profileNameSaid = said("profile_name");
  const profileName = profileNameSaid === undefined ? null : readProfileName(profileNameSaid);
  const profileDir =
    profileName !== null && !pgStore && store !== ":memory:" && env.AVIOOS_SETTINGS !== undefined && env.AVIOOS_SETTINGS !== ""
      ? dirname(resolve(env.AVIOOS_SETTINGS))
      : null;

  // CL11, CL16: optional isolated `avioos runner` endpoint and 32-byte secret (must differ from `AVIOOS_KEY`).
  const flowRunnerSaid = said("flow_runner");
  let flowRunner: StartSettings["flowRunner"] = null;
  if (flowRunnerSaid !== undefined) {
    if (typeof flowRunnerSaid !== "string" || flowRunnerSaid.trim() === "") {
      throw invalid("flow_runner", "must be a valid http(s):// or ws(s):// URL");
    }
    const runnerUrl = parseFlowRunnerUrl(flowRunnerSaid.trim());
    const runnerSecretFileSaid = said("runner_secret_file");
    let runnerSecret: Buffer;
    if (runnerSecretFileSaid !== undefined) {
      const secretPath = readPath(runnerSecretFileSaid, "runner_secret_file");
      runnerSecret = parseRunnerSecretHex(readSecretFile(secretPath, "runner_secret_file"), "runner_secret_file");
    } else if (rawEnvRunnerSecret !== undefined && rawEnvRunnerSecret.trim() !== "") {
      runnerSecret = parseRunnerSecretHex(rawEnvRunnerSecret, "AVIOOS_RUNNER_SECRET");
    } else {
      throw invalid("runner_secret_file", "or AVIOOS_RUNNER_SECRET is required when flow_runner (AVIOOS_FLOW_RUNNER) is set");
    }
    if (hasInlineKey && key !== undefined && /^[0-9a-f]{64}$/i.test(key.trim())) {
      const keyBuf = Buffer.from(key.trim(), "hex");
      if (keyBuf.length === runnerSecret.length && timingSafeEqual(keyBuf, runnerSecret)) {
        throw invalid("runner_secret_file", "runner secret must differ from AVIOOS_KEY");
      }
    }
    flowRunner = { url: runnerUrl, secret: runnerSecret };
  }

  // SM10, SM11, A47: optional embedding model and RAM cap override (locked from HTTP changes when set).
  const meaningProtoSaid = said("meaning_protocol");
  const meaningUrlSaid = said("meaning_url");
  const meaningModelSaid = said("meaning_model");
  const meaningKeyFileSaid = said("meaning_api_key_file");
  const meaningAllowRemote = yesOrNo(said("meaning_allow_remote_https") ?? false, "meaning_allow_remote_https");
  const meaningRamMbSaid = said("meaning_ram_mb");
  const meaningRamBytes =
    meaningRamMbSaid === undefined ? null : whole(meaningRamMbSaid, "meaning_ram_mb", 64, 64, 8_192) * MIB;
  let meaning: MeaningStartSetting | null = null;
  if (meaningProtoSaid !== undefined || meaningUrlSaid !== undefined || meaningModelSaid !== undefined) {
    if (meaningProtoSaid !== "ollama" && meaningProtoSaid !== "openai") {
      throw invalid("meaning_protocol", "must be ollama or openai when meaning settings are set");
    }
    if (typeof meaningUrlSaid !== "string" || meaningUrlSaid.trim() === "") {
      throw invalid("meaning_url", "is required when meaning settings are set");
    }
    if (typeof meaningModelSaid !== "string" || meaningModelSaid.trim() === "") {
      throw invalid("meaning_model", "is required when meaning settings are set");
    }
    let parsedMeaningUrl: URL;
    try {
      parsedMeaningUrl = new URL(meaningUrlSaid.trim());
    } catch {
      throw invalid("meaning_url", "is not a valid URL");
    }
    if (parsedMeaningUrl.protocol !== "http:" && parsedMeaningUrl.protocol !== "https:" && parsedMeaningUrl.protocol !== "unix:") {
      throw invalid("meaning_url", "must use http:, https:, or unix:");
    }
    if (parsedMeaningUrl.username !== "" || parsedMeaningUrl.password !== "") {
      throw invalid("meaning_url", "must not contain userinfo credentials");
    }
    if (parsedMeaningUrl.protocol === "https:" && !meaningAllowRemote) {
      throw invalid("meaning_allow_remote_https", "must be yes when meaning_url uses https:");
    }
    let meaningApiKey: string | null = null;
    if (meaningKeyFileSaid !== undefined) {
      const kp = readPath(meaningKeyFileSaid, "meaning_api_key_file");
      const rawKey = readSecretFile(kp, "meaning_api_key_file").trim();
      if (rawKey === "" || /[\u0000-\u001f\u007f]/.test(rawKey)) {
        throw invalid("meaning_api_key_file", "must contain a valid single-line key");
      }
      meaningApiKey = rawKey;
    } else if (rawEnvMeaningApiKey !== undefined && rawEnvMeaningApiKey.trim() !== "") {
      const rawKey = rawEnvMeaningApiKey.trim();
      if (/[\u0000-\u001f\u007f]/.test(rawKey)) {
        throw invalid("AVIOOS_MEANING_API_KEY", "must contain a valid single-line key");
      }
      meaningApiKey = rawKey;
    }
    meaning = {
      protocol: meaningProtoSaid,
      url: meaningUrlSaid.trim().replace(/\/+$/, ""),
      model: meaningModelSaid.trim(),
      apiKey: meaningApiKey,
      allowRemoteHttps: meaningAllowRemote,
    };
  }

  return {
    store,
    port,
    listen,
    listenDefault: listenSaid === undefined,
    hosts,
    tls,
    keyFile,
    keychain,
    key: hasInlineKey ? key : null,
    keyReplaced,
    recover,
    plainHttp,
    front,
    origin,
    origins,
    files,
    filesLimit: mebibytes(said("files_limit"), "files_limit", FILES_LIMIT_MIB, 1, 1024),
    filesUnpackedLimit,
    filesFree: mebibytes(said("files_free"), "files_free", FILES_FREE_MIB, 0, 1_048_576),
    gatewayHosts,
    gatewayUnpackedLimit,
    flows: whole(said("flows"), "flows", FLOWS, 1, 256),
    flowSeconds: whole(said("flow_seconds"), "flow_seconds", FLOW_SECONDS, 1, FLOW_SECONDS_AT_MOST),
    runs: whole(said("runs"), "runs", RUNS, 1, 100_000),
    runDays: whole(said("run_days"), "run_days", RUN_DAYS, 1, 365),
    socket,
    logs,
    updates,
    keyInEnvironment,
    profileName,
    profileDir,
    upgradeCopy,
    upgradeSeconds,
    shutdownSeconds,
    replicaId,
    cache,
    s3,
    workloadIdentity,
    flowRunner,
    meaning,
    meaningRamBytes,
  };
}

/**
 * CL8, CL16: validates and reads S3 or workload-identity HTTPS configuration for an object-storage URL
 * (`s3://...` or `https://...`) from `env`, honoring `AVIOOS_KEY_IN_ENVIRONMENT=no` and `readSecretFile`.
 */
export function readObjectFilesConfig(
  url: string,
  env: Environment = process.env,
): { kind: "s3"; bucket: string; prefix: string; endpoint: string; region: string; accessKeyId: string; secretAccessKey: string } | { kind: "https"; baseUrl: string; prefix: string; tokenUrl: string; tokenHeader: ParsedTokenHeader | null } {
  const trimmed = url.trim();
  const keyInEnvironment = yesOrNo(env.AVIOOS_KEY_IN_ENVIRONMENT ?? true, "key_in_environment");
  const rawSecret = env.AVIOOS_S3_SECRET_ACCESS_KEY;
  if (!keyInEnvironment && rawSecret !== undefined && rawSecret.trim() !== "") {
    throw invalid("s3_secret_access_key", "is not allowed in the environment when key_in_environment is no; use AVIOOS_S3_CREDENTIALS_FILE");
  }
  if (isS3FilesUrl(trimmed)) {
    const loc = parseS3FilesUrl(trimmed);
    const endpointRaw = env.AVIOOS_S3_ENDPOINT?.trim() ?? "";
    if (endpointRaw === "") throw invalid("s3_endpoint", "is required when files (AVIOOS_FILES) is s3://");
    const endpoint = parseS3Endpoint(endpointRaw);
    const regionRaw = env.AVIOOS_S3_REGION?.trim() ?? "";
    if (regionRaw === "" || /[\r\n\u0000\s]/.test(regionRaw)) {
      throw invalid("s3_region", "is required when files (AVIOOS_FILES) is s3://");
    }
    const credsFile = env.AVIOOS_S3_CREDENTIALS_FILE?.trim();
    let accessKeyId = "";
    let secretAccessKey = "";
    if (credsFile !== undefined && credsFile !== "") {
      const parsedCreds = parseS3Credentials(readSecretFile(readPath(credsFile, "s3_credentials_file"), "s3_credentials_file"));
      accessKeyId = parsedCreds.accessKeyId;
      secretAccessKey = parsedCreds.secretAccessKey;
    } else {
      accessKeyId = env.AVIOOS_S3_ACCESS_KEY_ID?.trim() ?? "";
      secretAccessKey = rawSecret?.trim() ?? "";
      if (accessKeyId === "" || secretAccessKey === "") {
        throw invalid("s3_credentials_file", "or AVIOOS_S3_ACCESS_KEY_ID/AVIOOS_S3_SECRET_ACCESS_KEY is required when files (AVIOOS_FILES) is s3://");
      }
      if (/[\r\n\u0000]/.test(accessKeyId) || /[\r\n\u0000]/.test(secretAccessKey)) {
        throw invalid("s3_credentials_file", "S3 credentials contain invalid control characters");
      }
    }
    return { kind: "s3", bucket: loc.bucket, prefix: loc.prefix, endpoint, region: regionRaw, accessKeyId, secretAccessKey };
  }
  if (isHttpsFilesUrl(trimmed)) {
    const loc = parseHttpsFilesUrl(trimmed);
    const auth = env.AVIOOS_FILES_AUTH?.trim();
    if (auth !== "workload-identity") {
      throw invalid("files_auth", "must be \"workload-identity\" when files (AVIOOS_FILES) is https://");
    }
    const tokenUrlRaw = env.AVIOOS_FILES_TOKEN_URL?.trim() ?? "";
    if (tokenUrlRaw === "") throw invalid("files_token_url", "is required when files_auth is workload-identity");
    const tokenUrl = parseTokenUrl(tokenUrlRaw);
    const headerRaw = env.AVIOOS_FILES_TOKEN_HEADER;
    const tokenHeader = headerRaw !== undefined && headerRaw.trim() !== "" ? parseTokenHeader(headerRaw) : null;
    return { kind: "https", baseUrl: loc.baseUrl, prefix: loc.prefix, tokenUrl, tokenHeader };
  }
  throw invalid("files", "is not a supported archive storage URL");
}

/**
 * GW2: Atom's own names, the name of its origin and of every origin that may read its
 * answers (W13), each without its port: none of them is ever a host of the gateway, as
 * pages under one name share its cookies whatever the port.
 */
export function ownNames(settings: Pick<StartSettings, "hosts" | "origin" | "origins">): string[] {
  const ofOrigins = [settings.origin, ...settings.origins].filter(origin => origin !== null).map(origin => new URL(origin).hostname);
  return [...new Set(["localhost", "127.0.0.1", "[::1]", ...settings.hosts.map(withoutPort), ...ofOrigins])];
}

/** A42: the origin set, or on this machine `http://localhost:<port>` (`https` with a certificate). */
export function originOf(settings: StartSettings, port: number): string {
  return settings.origin ?? `${settings.tls ? "https" : "http"}://localhost:${port}`;
}

/**
 * A37: `<name of the store file>-<the first 16 hex digits of the SHA-256 of its folder>.key`
 * in `$XDG_CONFIG_HOME/atom`, or `~/.config/atom` when that is not set. The folder is the
 * one the store is really in, links followed, so that two names of one folder are one key.
 */
export function defaultKeyFile(store: string, env: Environment = process.env): string {
  let folder: string;
  try {
    folder = realpathSync(dirname(store));
  } catch (error) {
    throw invalid("store", `its folder ${dirname(store)} is not there`, error);
  }
  const xdgConfig = env.XDG_CONFIG_HOME;
  const config = xdgConfig !== undefined && isAbsolute(xdgConfig) ? xdgConfig : join(env.HOME ? env.HOME : homedir(), ".config");
  const of = createHash("sha256").update(folder).digest("hex").slice(0, 16);
  return join(resolve(config), "atom", `${basename(store)}-${of}.key`);
}

/**
 * A47, CL16: reads the non-secret `AVIOOS_SETTINGS` JSON file via `openSync` -> `fstatSync(fd)` -> bounded
 * read (<= 64 KiB, following volume symlinks such as `..data/`). Owned by `geteuid()` or UID `0` (for
 * read-only container config mounts) with `(mode & 0o022) === 0` (`0644`/`0444` accepted, `0664` refused).
 */
function readFile(path: string): Partial<Record<InFile, unknown>> {
  let text: string;
  let handle: number | null = null;
  try {
    handle = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(handle);
    if (!stat.isFile()) throw invalid("AVIOOS_SETTINGS", `${path} is not a file`);
    if (stat.size > SECRET_FILE_MAX_BYTES) throw invalid("AVIOOS_SETTINGS", `${path} exceeds ${SECRET_FILE_MAX_BYTES} bytes`);
    // A47, CL16: owned by this user or UID 0 (read-only ConfigMap mount), writable by owner alone.
    const euid = process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
    if (euid !== null && stat.uid !== euid && stat.uid !== 0) {
      throw invalid("AVIOOS_SETTINGS", `${path} belongs to another user`);
    }
    if ((stat.mode & 0o022) !== 0) throw invalid("AVIOOS_SETTINGS", `${path} can be written by others than its owner`);
    const buf = Buffer.allocUnsafe(SECRET_FILE_MAX_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = readSync(handle, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > SECRET_FILE_MAX_BYTES) throw invalid("AVIOOS_SETTINGS", `${path} exceeds ${SECRET_FILE_MAX_BYTES} bytes`);
    }
    text = buf.subarray(0, total).toString("utf8");
  } catch (error) {
    if (error instanceof AtomError) throw error;
    throw invalid("AVIOOS_SETTINGS", `${path} cannot be read`, error);
  } finally {
    if (handle !== null) closeSync(handle);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw invalid("AVIOOS_SETTINGS", `${path} is not JSON`, error);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid("AVIOOS_SETTINGS", `${path} is not a JSON object`);
  for (const name of Object.keys(parsed)) {
    if (!(IN_FILE as readonly string[]).includes(name)) throw invalid("AVIOOS_SETTINGS", `${path} names ${JSON.stringify(name)}, which is not a setting a file can hold`);
  }
  return parsed as Partial<Record<InFile, unknown>>;
}

function readStore(value: unknown, sourceName: "store" | "store_file" = "store"): string {
  if (value === undefined) throw invalid(sourceName, "is needed: the store file, a PostgreSQL URL, or :memory:");
  if (value === ":memory:") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (isPostgresUrl(trimmed)) {
      // CL1: validate URL structure without ever echoing credentials or raw URL.
      try {
        parsePostgresUrl(trimmed);
      } catch (error) {
        if (error instanceof AtomError && error.code === "settings.invalid") throw error;
        throw invalid(sourceName, "is not a valid PostgreSQL URL");
      }
      return trimmed;
    }
    if (trimmed.includes("://")) {
      throw invalid(sourceName, "is not a supported store URL");
    }
  }
  return readPath(value, sourceName);
}

/**
 * CL16, A37: reads a mounted secret file (`store_file`, etc.) via `openSync` -> `fstatSync(fd)` -> bounded read (<= 64 KiB),
 * following volume symlinks (e.g. `..data/`). Must be a regular file owned either by `geteuid()` with `(mode & 0o077) === 0`,
 * or (when non-root) by UID `0` with `(mode & 0o037) === 0 && (mode & 0o040) !== 0` and GID matching `getegid()` or `getgroups()`.
 */
export function readSecretFile(path: string, name: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) throw invalid(name, `${path} is not a file`);
    if (st.size > SECRET_FILE_MAX_BYTES) throw invalid(name, `${path} exceeds ${SECRET_FILE_MAX_BYTES} bytes`);
    const euid = process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
    if (euid !== null) {
      if (st.uid === euid) {
        if ((st.mode & 0o077) !== 0) throw invalid(name, `${path} can be read or written by others than its owner`);
      } else if (euid !== 0 && st.uid === 0) {
        const egid = process.getegid ? process.getegid() : null;
        const groups = process.getgroups ? process.getgroups() : [];
        const gidOk = (egid !== null && st.gid === egid) || groups.includes(st.gid);
        if (!gidOk || (st.mode & 0o037) !== 0 || (st.mode & 0o040) === 0) {
          throw invalid(name, `${path} has unsafe permissions or group ownership`);
        }
      } else {
        throw invalid(name, `${path} belongs to another user`);
      }
    }
    const buf = Buffer.allocUnsafe(SECRET_FILE_MAX_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > SECRET_FILE_MAX_BYTES) throw invalid(name, `${path} exceeds ${SECRET_FILE_MAX_BYTES} bytes`);
    }
    return buf.subarray(0, total).toString("utf8");
  } catch (error) {
    if (error instanceof AtomError) throw error;
    throw invalid(name, `${path} cannot be read`, error);
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function readUpgradeCopy(value: string | undefined): number | null {
  if (value === undefined || value === "") return null;
  if (!/^[1-9]\d{0,5}$/.test(value)) {
    throw invalid("AVIOOS_UPGRADE_COPY", "must be the store's current format number (a positive whole number)");
  }
  return Number(value);
}

function readReplicaId(value: unknown): string {
  if (typeof value !== "string" || !isValidReplicaId(value)) {
    throw invalid("replica_id", "must be 1 to 64 safe ASCII characters (A-Z, a-z, 0-9, ., _, :, -)");
  }
  return value;
}

function readCacheDir(value: unknown): string {
  const path = readPath(value, "cache");
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) throw invalid("cache", `${path} is not a folder`);
    if (process.getuid && st.uid !== process.getuid()) throw invalid("cache", `${path} belongs to another user`);
    if ((st.mode & 0o077) !== 0) throw invalid("cache", `${path} is accessible to others than its owner`);
  } catch (error) {
    if (error instanceof AtomError) throw error;
    if ((error as { code?: unknown }).code !== "ENOENT") throw invalid("cache", `${path} cannot be inspected`, error);
  }
  return path;
}

function readPath(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "" || value.includes("\0")) throw invalid(name, "is not a path");
  return resolve(value);
}

/** A47, OW12: a valid profile name (`^[a-z][a-z0-9-]{0,31}$`). */
function readProfileName(value: unknown): string {
  if (typeof value !== "string" || !PROFILE_NAME_RE.test(value)) {
    throw invalid("profile_name", `${JSON.stringify(value)} is not a valid profile name`);
  }
  return value;
}

/** DI3: key_file may name a file path or (on macOS) `keychain:<profile>`. */
function readKeyLocation(value: unknown, platform: NodeJS.Platform): { keyFile: string | null; keychain: string | null } {
  if (typeof value === "string" && value.startsWith("keychain:")) {
    if (platform !== "darwin") throw invalid("key_file", "keychain storage is only available on macOS");
    const account = value.slice("keychain:".length);
    if (!PROFILE_NAME_RE.test(account)) throw invalid("key_file", `${JSON.stringify(value)} is not a valid keychain profile name`);
    return { keyFile: null, keychain: account };
  }
  return { keyFile: readPath(value, "key_file"), keychain: null };
}

/** DI8: maximum UTF-8 byte length of a Unix socket path (`sun_path` minus NUL). */
export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

/** DI8: socket path must lie in an existing folder writable by its owner alone, fit `sun_path`, and not point at a non-socket file. */
function readSocket(value: unknown, platform: NodeJS.Platform): string {
  const path = readPath(value, "socket");
  const maxBytes = maxSocketPathBytes(platform);
  if (Buffer.byteLength(path, "utf8") > maxBytes) {
    throw invalid("socket", `${path} exceeds Unix socket path limit of ${maxBytes} bytes`);
  }
  const parent = dirname(path);
  let dirStat;
  try {
    dirStat = statSync(parent);
  } catch (error) {
    throw invalid("socket", `its folder ${parent} is not there`, error);
  }
  if (!dirStat.isDirectory()) throw invalid("socket", `${parent} is not a folder`);
  if (process.getuid && dirStat.uid !== process.getuid()) throw invalid("socket", `${parent} belongs to another user`);
  if ((dirStat.mode & 0o022) !== 0) throw invalid("socket", `${parent} can be written by others than its owner`);
  try {
    const existing = lstatSync(path);
    if (!existing.isSocket()) throw invalid("socket", `${path} already exists and is not a socket`);
    if (process.getuid && existing.uid !== process.getuid()) throw invalid("socket", `${path} belongs to another user`);
  } catch (error) {
    if (error instanceof AtomError) throw error;
    if ((error as { code?: unknown }).code !== "ENOENT") throw invalid("socket", `${path} cannot be inspected`, error);
  }
  return path;
}

/** DI5: logs folder, if it already exists, must be a directory owned by this user and inaccessible to others (0700). */
function readLogsDir(value: unknown): string {
  const path = readPath(value, "logs");
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) throw invalid("logs", `${path} is not a folder`);
    if (process.getuid && st.uid !== process.getuid()) throw invalid("logs", `${path} belongs to another user`);
    if ((st.mode & 0o077) !== 0) throw invalid("logs", `${path} is accessible to others than its owner`);
  } catch (error) {
    if (error instanceof AtomError) throw error;
    if ((error as { code?: unknown }).code !== "ENOENT") throw invalid("logs", `${path} cannot be inspected`, error);
  }
  return path;
}

function readPort(value: unknown): number {
  if (value === undefined) return DEFAULT_PORT;
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,5}$/.test(text) || Number(text) > 65535) throw invalid("port", "is not a port: a whole number from 0 to 65535");
  return Number(text);
}

/** G18, G19, G21: a size, said in whole mebibytes. */
function mebibytes(value: unknown, name: string, unsaid: number, least: number, most: number): number {
  if (value === undefined) return unsaid * MIB;
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,7}$/.test(text) || Number(text) < least || Number(text) > most) throw invalid(name, `is not a size: a whole number of mebibytes from ${least} to ${most}`);
  return Number(text) * MIB;
}

/** F14: a whole number within its range. */
function whole(value: unknown, name: string, unsaid: number, least: number, most: number): number {
  if (value === undefined) return unsaid;
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,6}$/.test(text) || Number(text) < least || Number(text) > most) throw invalid(name, `is not a whole number from ${least} to ${most}`);
  return Number(text);
}

/** CL8: parses JSON `{ access_key_id, secret_access_key }` (or camelCase) from `s3_credentials_file` without echoing secrets. */
function parseS3Credentials(raw: string): { accessKeyId: string; secretAccessKey: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid("s3_credentials_file", "must be a JSON object with access_key_id and secret_access_key");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalid("s3_credentials_file", "must be a JSON object with access_key_id and secret_access_key");
  }
  const rec = parsed as Record<string, unknown>;
  const id = typeof rec.access_key_id === "string" ? rec.access_key_id : typeof rec.accessKeyId === "string" ? rec.accessKeyId : "";
  const secret = typeof rec.secret_access_key === "string" ? rec.secret_access_key : typeof rec.secretAccessKey === "string" ? rec.secretAccessKey : "";
  if (id.trim() === "" || secret.trim() === "" || /[\r\n\u0000]/.test(id) || /[\r\n\u0000]/.test(secret)) {
    throw invalid("s3_credentials_file", "is missing valid access_key_id or secret_access_key");
  }
  return { accessKeyId: id.trim(), secretAccessKey: secret.trim() };
}

/** An address is written as an address, never as a name: a name could mean another machine tomorrow. */
function readAddress(value: string, name: string): string {
  if (isIP(value) === 0) throw invalid(name, `${JSON.stringify(value)} is not an IP address`);
  return value;
}

/** CL16: `AVIOOS_FRONT` accepts single IPs and IPv4/IPv6 CIDRs, refusing DNS names, zone IDs, `/0`, and `::ffff:0:0/96` covers. */
function readFrontEntry(value: string): string {
  const parsed = parseFrontCidr(value);
  if (parsed === null) {
    throw invalid("front", `${JSON.stringify(value)} is not a valid IP address or CIDR (no DNS names, zone IDs, /0, or ::ffff:0:0/96 covers)`);
  }
  return parsed.canonical;
}

export function isLoopback(address: string): boolean {
  return isLoopbackIp(address);
}

/** GW2: a name the gateway may answer, or `*.<name>`: lower case, without a port. */
function readGatewayHost(value: string): string {
  if (!isPattern(value)) throw invalid("gateway_hosts", `${JSON.stringify(value)} is not a name or *.<name>: labels of a-z, 0-9 and -, in lower case, without a port`);
  return value;
}

/** A name as a `Host` header carries it: lower case, with its port when it is not the default of the scheme. */
function readHost(value: string): string {
  const host = value.toLowerCase();
  let url: URL;
  try {
    url = new URL(`http://${host}/`);
  } catch {
    throw invalid("hosts", `${JSON.stringify(value)} is not a host`);
  }
  if (url.host !== host || url.username !== "" || url.password !== "") {
    throw invalid("hosts", `${JSON.stringify(value)} is not a host as Host carries it${url.host ? ` (${url.host})` : ""}`);
  }
  return host;
}

function readTls(cert: unknown, key: unknown): StartSettings["tls"] {
  if (cert === undefined && key === undefined) return null;
  if (cert === undefined || key === undefined) throw invalid(cert === undefined ? "cert" : "cert_key", "is needed with the other: a certificate goes with its key");
  const files = { cert: readPath(cert, "cert"), key: readPath(key, "cert_key") };
  for (const [name, path] of [["cert", files.cert], ["cert_key", files.key]] as const) {
    let file: boolean;
    try {
      file = statSync(path).isFile();
    } catch (error) {
      throw invalid(name, `${path} is not there`, error);
    }
    if (!file) throw invalid(name, `${path} is not a file`);
  }
  return files;
}

/** An origin as a browser sends it: a scheme, a host and a port, nothing else. Never `*` or `null` (W13). */
export function readOrigin(value: unknown, name: string): string {
  if (typeof value !== "string") throw invalid(name, "is not an origin");
  if (value === "*" || value === "null") throw invalid(name, `${value} is never an origin Atom names`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(name, `${JSON.stringify(value)} is not an origin`);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== value.replace(/\/$/, "")) {
    throw invalid(name, `${JSON.stringify(value)} is not an origin: a scheme, a host and a port`);
  }
  return url.origin;
}

function readReplaced(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  if (value === "none" || /^[0-9a-f]{16}$/.test(value)) return value;
  throw invalid("AVIOOS_KEY_REPLACED", "is not the beginning of the store's fingerprint (16 hex digits, as the refusal shows it) or none");
}

function list(value: unknown, name: string): string[] {
  if (typeof value === "string") return value.split(",").map(item => item.trim()).filter(item => item !== "");
  if (Array.isArray(value) && value.every(item => typeof item === "string")) return value as string[];
  throw invalid(name, "is not a list: text separated by commas, or an array of text");
}

function yesOrNo(value: unknown, name: string): boolean {
  if (typeof value === "boolean") return value;
  if (value === "yes" || value === "true" || value === "1") return true;
  if (value === "no" || value === "false" || value === "0") return false;
  throw invalid(name, "is not yes or no");
}

function invalid(name: string, what: string, cause?: unknown): AtomError {
  const named = name in IN_ENVIRONMENT ? `${name} (${IN_ENVIRONMENT[name as InFile]})` : name;
  return new AtomError("settings.invalid", `${named} ${what}`, cause);
}

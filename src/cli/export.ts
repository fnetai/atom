// CL6, CL7 (ST8): streaming NDJSON store export and import, with optional registry archive transfer.
// Moves a live Atom store between files or engines preserving atom IDs and empty W14/recoveries
// folder shells, excluding secret descendants and governed-secret grant lists, validating ST16
// invariants and SHA-256 integrity on import, and transferring verified G18/G19 registry archives.

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createGunzip } from "node:zlib";
import {
  AtomError,
  DEPTH_LIMIT,
  DOC_LIMIT,
  GRANT_LIMIT,
  GROUP_GRANTS_LIMIT,
  NAME_LIMIT,
  type Id,
  type JsonObject,
} from "../../contract/model";
import { fold } from "../kernel/fold";
import { Kernel, type ExportLinkRow, type ExportMeta, type ExportRow } from "../kernel/kernel";
import { LINK_KEY_MAX_BYTES } from "../kernel/links";
import { hasPostgresCredentials, isPostgresUrl, parsePostgresUrl } from "../kernel/pg-url";
import { levelOf, newId, pathUnder, readConfig, readDoc, readUrn, SEPARATOR } from "../kernel/rules";
import { FORMAT } from "../kernel/store";
import { TYPE_CHAIN_MAX } from "../kernel/text";
import { SECRET_FOLDERS } from "../server/atoms";
import type { Files, Incoming } from "../server/registry/files/folder";
import { isObjectFilesUrl, openS3Files, openWorkloadIdentityFiles, parseHttpsFilesUrl, parseS3FilesUrl } from "../server/registry/files/object";
import { TarReader } from "../server/registry/files/tar";
import { FILES_LIMIT_MIB, FILES_UNPACKED_LIMIT_MIB, readObjectFilesConfig, readSecretFile } from "../server/settings";
import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import type { EnvMap } from "./paths";
import { ensurePrivateDir, loadProfile, resolveProfile, type LocalProfile, type ProfileEnv } from "./profiles";

const STREAM_VERSION = 1;
const DIGEST_RE = /^sha256-[0-9a-f]{64}$/;
const PG_URL_RE = /^postgres(?:ql)?:\/\//i;
const REMOTE_ARCHIVE_URL_RE = /^(?:s3|https?):\/\//i;
const ID_BYTES = 12;
/** Max UTF-8 byte length of one NDJSON line (doc + config + metadata envelope). */
const MAX_LINE_BYTES = 2 * DOC_LIMIT + 32 * 1024;
/** Max entries allowed in `header.unindexed` (matches `SC12` bounded folder list). */
const MAX_UNINDEXED = 256;
/** G19 / `src/server/settings.ts`: upper bounds in MiB for `AVIOOS_FILES_LIMIT` and `AVIOOS_FILES_UNPACKED_LIMIT`. */
const FILES_LIMIT_MAX_MIB = 1024;
const FILES_UNPACKED_LIMIT_MAX_MIB = 65_536;
const MIB = 1024 * 1024;

const GRANT_LIST = "atom.rbac";
const GRANT_TO_USER = "atom.rbac.user";
const GRANT_TO_GROUP = "atom.rbac.group";
const FIXED_TYPES = new Set([GRANT_LIST, GRANT_TO_USER, GRANT_TO_GROUP]);
const VERSION_BASE = "registry.version";
const ARCHIVE_TYPE = "registry.archive";

/** CL6: W14 secret folders plus `system/recoveries` — keep the empty folder shell, exclude descendants. */
const EXCLUDED_FOLDER_URNS: readonly string[] = [...SECRET_FOLDERS, "recoveries"];
const EXCLUDED_URN_SET = new Set<string>(EXCLUDED_FOLDER_URNS);
/** GR1/GR3 (ST8): code-enforced folders whose shells and descendants may never appear as link ends. */
const BLOCKED_LINK_URN_SET = new Set<string>([...EXCLUDED_FOLDER_URNS, "rbac"]);
const linkUtf8 = new TextEncoder();

function isBlockedLinkPath(path: string, blockedFolderIds: ReadonlySet<Id>): boolean {
  if (blockedFolderIds.size === 0) return false;
  for (const seg of path.split(SEPARATOR)) {
    if (blockedFolderIds.has(seg)) return true;
  }
  return false;
}

export interface StoreTargetFlags {
  profile?: string;
  store?: string;
  storeFile?: string;
}

export interface ExportCommandOptions extends StoreTargetFlags {
  out?: string;
  archives?: string;
  json?: boolean;
  env: EnvMap;
  profileEnv: ProfileEnv;
  now?: () => Date;
  /** Optional sink when streaming to stdout in tests; defaults to writing directly to `process.stdout` with backpressure. */
  writeStdout?: (chunk: string) => void | Promise<void>;
}

export interface ExportResult {
  atoms: number;
  links: number;
  archives: number;
  sha256: string;
  out: string | null;
}

export interface ImportCommandOptions extends StoreTargetFlags {
  inPath?: string;
  archives?: string;
  env: EnvMap;
  profileEnv: ProfileEnv;
  now?: () => Date;
  /** Optional stdin bytes/stream for tests when `--in` is omitted or `-`. */
  stdinBytes?: Uint8Array;
}

export interface ImportResult {
  atoms: number;
  links: number;
  archives: number;
  sha256: string;
  store: string;
}

interface ResolvedTarget {
  store: string;
  filesDir: string | null;
  fromStoreFile: boolean;
  isPostgres: boolean;
}

interface ArchiveRef {
  digest: string;
  expectedSize: number | null;
  expectedCount: number | null;
  held: number;
}

interface VerifiedArchive {
  digest: string;
  size: number;
  count: number;
  held: number;
}

/** CL6: checks whether a PostgreSQL URL carries embedded credentials (`userinfo@` or `password=` query param). */
function hasUrlCredentials(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.username !== "" || u.password !== "") return true;
    for (const key of u.searchParams.keys()) {
      if (key.toLowerCase() === "password") return true;
    }
    return false;
  } catch {
    // Malformed URL with `@` in authority or `password=` — fail closed as credential-bearing.
    return /:\/\/[^/?#]*@/.test(raw) || /[?&]password=/i.test(raw);
  }
}

/** Writes a chunk to a Node/Bun writable stream, awaiting `"drain"` on backpressure and failing cleanly on stream error. */
async function writeWithBackpressure(stream: NodeJS.WriteStream, chunk: string): Promise<void> {
  if (stream.write(chunk)) return;
  await new Promise<void>((resolveWrite, rejectWrite) => {
    const onDrain = () => {
      stream.off("error", onError);
      resolveWrite();
    };
    const onError = (err: Error) => {
      stream.off("drain", onDrain);
      rejectWrite(err);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
  });
}

/** CL16: reads a secret store-URL file via `readSecretFile` (follows K8s volume symlinks, enforces owner/group mode, <= 64 KiB). */
function readStoreFile(filePath: string, label: string): string {
  try {
    return readSecretFile(resolve(filePath), label).trim();
  } catch (error) {
    if (error instanceof AtomError) {
      throw new CliError("settings.invalid", error.about ?? `${label} cannot be read`, { exitCode: EXIT_FAIL });
    }
    throw new CliError("settings.invalid", `${label} cannot be read`, { exitCode: EXIT_FAIL });
  }
}

/** Matches `settings.ts` `yesOrNo` semantics for `AVIOOS_KEY_IN_ENVIRONMENT` (fails closed on invalid values). */
function isKeyInEnvDisabled(value: string | undefined): boolean {
  if (value === undefined || value.trim() === "") return false;
  const norm = value.trim().toLowerCase();
  if (norm === "yes" || norm === "true" || norm === "1") return false;
  if (norm === "no" || norm === "false" || norm === "0") return true;
  throw new CliError("settings.invalid", "AVIOOS_KEY_IN_ENVIRONMENT must be yes or no", { exitCode: EXIT_FAIL });
}

/** Resolves the store path and archive directory for `export` or `import` per CL6, CL7, and G21. */
async function resolveStoreTarget(
  kind: "export" | "import",
  opts: StoreTargetFlags & { env: EnvMap; profileEnv: ProfileEnv },
): Promise<ResolvedTarget> {
  const hasProfile = opts.profile !== undefined;
  const hasStore = opts.store !== undefined;
  const hasStoreFile = opts.storeFile !== undefined;

  if (hasProfile && (hasStore || hasStoreFile)) {
    throw new CliError("input.invalid", "--profile cannot be combined with --store or --store-file", { exitCode: EXIT_USAGE });
  }
  if (hasStore && hasStoreFile) {
    throw new CliError("input.invalid", "--store cannot be combined with --store-file", { exitCode: EXIT_USAGE });
  }

  let rawStore: string | undefined;
  let profileFiles: string | undefined;
  let fromStoreFile = false;

  if (hasProfile) {
    const loaded = loadProfile(opts.profileEnv, opts.profile!);
    if (loaded.kind !== "local") {
      throw new CliError("input.invalid", `${kind} is only for local profiles (${loaded.name} is remote)`, { exitCode: EXIT_USAGE });
    }
    rawStore = loaded.settings.store;
    if (isPostgresUrl(rawStore.trim()) && (hasUrlCredentials(rawStore.trim()) || hasPostgresCredentials(rawStore.trim()))) {
      throw new CliError(
        "settings.invalid",
        "PostgreSQL URLs with credentials are not allowed in profile settings; use --store-file or AVIOOS_STORE_FILE",
        { exitCode: EXIT_FAIL },
      );
    }
    profileFiles = loaded.settings.files;
  } else if (hasStore) {
    const val = opts.store!.trim();
    if (val === "") throw new CliError("input.invalid", "--store cannot be empty", { exitCode: EXIT_USAGE });
    if (PG_URL_RE.test(val)) {
      if (hasUrlCredentials(val) || hasPostgresCredentials(val)) {
        throw new CliError(
          "settings.invalid",
          "PostgreSQL URLs with credentials are not accepted in --store; use --store-file or AVIOOS_STORE_FILE",
          { exitCode: EXIT_FAIL },
        );
      }
    }
    rawStore = val;
  } else if (hasStoreFile) {
    fromStoreFile = true;
    const val = readStoreFile(opts.storeFile!, "--store-file");
    if (val === "") throw new CliError("settings.invalid", "--store-file is empty", { exitCode: EXIT_FAIL });
    rawStore = val;
  } else if (opts.env.AVIOOS_STORE_FILE && opts.env.AVIOOS_STORE_FILE.trim() !== "") {
    fromStoreFile = true;
    const val = readStoreFile(opts.env.AVIOOS_STORE_FILE.trim(), "AVIOOS_STORE_FILE");
    if (val === "") throw new CliError("settings.invalid", "AVIOOS_STORE_FILE is empty", { exitCode: EXIT_FAIL });
    rawStore = val;
  } else if (opts.env.AVIOOS_STORE && opts.env.AVIOOS_STORE.trim() !== "") {
    const val = opts.env.AVIOOS_STORE.trim();
    if (PG_URL_RE.test(val) && (hasUrlCredentials(val) || hasPostgresCredentials(val)) && isKeyInEnvDisabled(opts.env.AVIOOS_KEY_IN_ENVIRONMENT)) {
      throw new CliError(
        "settings.invalid",
        "AVIOOS_STORE with embedded credentials is not allowed when AVIOOS_KEY_IN_ENVIRONMENT is no; use --store-file or AVIOOS_STORE_FILE",
        { exitCode: EXIT_FAIL },
      );
    }
    rawStore = val;
  } else if (kind === "export") {
    const profile = await resolveProfile(opts.profileEnv, undefined, { createDefault: false });
    if (profile.kind !== "local") {
      throw new CliError("input.invalid", `export is only for local profiles (${profile.name} is remote)`, { exitCode: EXIT_USAGE });
    }
    rawStore = (profile as LocalProfile).settings.store;
    if (isPostgresUrl(rawStore.trim()) && (hasUrlCredentials(rawStore.trim()) || hasPostgresCredentials(rawStore.trim()))) {
      throw new CliError(
        "settings.invalid",
        "PostgreSQL URLs with credentials are not allowed in profile settings; use --store-file or AVIOOS_STORE_FILE",
        { exitCode: EXIT_FAIL },
      );
    }
    profileFiles = (profile as LocalProfile).settings.files;
  } else {
    throw new CliError("input.invalid", "import requires --store <path>, --store-file <file>, or --profile <name>", { exitCode: EXIT_USAGE });
  }

  // Never echo raw store strings (which may hold a PostgreSQL URL or secret from --store-file).
  if (/[\r\n\u0000]/.test(rawStore)) {
    throw new CliError("settings.invalid", "invalid store path or unsupported store URL", { exitCode: EXIT_FAIL });
  }
  const envFiles = opts.env.AVIOOS_FILES?.trim();
  const resolveFilesTarget = (raw: string | undefined): string | null => {
    if (raw === undefined || raw === "") return null;
    if (isObjectFilesUrl(raw)) return raw;
    if (raw.includes("://")) {
      throw new CliError("settings.invalid", "AVIOOS_FILES is not a supported archive storage URL", { exitCode: EXIT_FAIL });
    }
    return resolve(raw);
  };
  if (isPostgresUrl(rawStore)) {
    try {
      parsePostgresUrl(rawStore);
    } catch {
      throw new CliError("settings.invalid", "invalid PostgreSQL store URL", { exitCode: EXIT_FAIL });
    }
    const filesDir = resolveFilesTarget(envFiles);
    return { store: rawStore, filesDir, fromStoreFile, isPostgres: true };
  }
  if (rawStore.includes("://")) {
    throw new CliError("settings.invalid", "invalid store path or unsupported store URL", { exitCode: EXIT_FAIL });
  }
  if (rawStore === ":memory:") {
    throw new CliError("input.invalid", "store must be a file path", { exitCode: EXIT_USAGE });
  }
  const storePath = resolve(rawStore);
  // G21 / src/server/settings.ts: default archive directory is `${store}.files`.
  const filesDir = resolveFilesTarget(envFiles) ?? (profileFiles ? resolveFilesTarget(profileFiles) : `${storePath}.files`);
  return { store: storePath, filesDir, fromStoreFile, isPostgres: false };
}

function readFilesLimits(env: EnvMap): { limit: number; unpackedLimit: number } {
  const parseMib = (raw: string | undefined, fallback: number, maxMib: number, name: string): number => {
    if (raw === undefined || raw.trim() === "") return fallback * MIB;
    if (!/^[1-9]\d*$/.test(raw.trim())) {
      throw new CliError("settings.invalid", `${name}: a whole number of mebibytes`, { exitCode: EXIT_FAIL });
    }
    const n = Number(raw.trim());
    if (!Number.isSafeInteger(n) || n > maxMib) {
      throw new CliError("settings.invalid", `${name}: out of range (1..${maxMib} MiB)`, { exitCode: EXIT_FAIL });
    }
    return n * MIB;
  };
  return {
    limit: parseMib(env.AVIOOS_FILES_LIMIT, FILES_LIMIT_MIB, FILES_LIMIT_MAX_MIB, "AVIOOS_FILES_LIMIT"),
    unpackedLimit: parseMib(env.AVIOOS_FILES_UNPACKED_LIMIT, FILES_UNPACKED_LIMIT_MIB, FILES_UNPACKED_LIMIT_MAX_MIB, "AVIOOS_FILES_UNPACKED_LIMIT"),
  };
}

/** CL7, CL8: validates `--archives <dir-or-url>` (local POSIX directory, `s3://...`, or `https://...`). */
function validateArchiveDirArg(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\u0000")) {
    throw new CliError("input.invalid", "--archives must be a directory path or object-storage URL", { exitCode: EXIT_USAGE });
  }
  if (isObjectFilesUrl(trimmed)) {
    try {
      if (trimmed.toLowerCase().startsWith("s3://")) parseS3FilesUrl(trimmed);
      else parseHttpsFilesUrl(trimmed);
    } catch (error) {
      const msg = error instanceof AtomError ? error.about ?? "invalid archive storage URL" : "invalid archive storage URL";
      throw new CliError("settings.invalid", msg, { exitCode: EXIT_FAIL });
    }
    return trimmed;
  }
  if (REMOTE_ARCHIVE_URL_RE.test(trimmed) || trimmed.includes("://")) {
    throw new CliError("settings.invalid", "--archives URL must be s3:// or https://", { exitCode: EXIT_FAIL });
  }
  return resolve(trimmed);
}

type ArchiveEndpoint =
  | { kind: "dir"; dir: string; cleanup?: undefined }
  | { kind: "object"; files: Files; cleanup: () => void };

function openArchiveEndpoint(target: string, env: EnvMap, mode: "read" | "write", label: string): ArchiveEndpoint {
  if (!isObjectFilesUrl(target)) {
    if (mode === "read") checkExistingArchiveDir(target, label);
    else ensurePrivateDir(target);
    return { kind: "dir", dir: target };
  }
  let cfg;
  try {
    cfg = readObjectFilesConfig(target, env);
  } catch (error) {
    const msg = error instanceof AtomError ? error.about ?? "invalid object storage settings" : "invalid object storage settings";
    throw new CliError("settings.invalid", msg, { exitCode: EXIT_FAIL });
  }
  const envCache = env.AVIOOS_CACHE?.trim();
  let scratchRoot: string;
  let ownedScratch = false;
  if (envCache !== undefined && envCache !== "") {
    scratchRoot = resolve(envCache);
  } else {
    scratchRoot = mkdtempSync(join(tmpdir(), "avioos-archives-"));
    ownedScratch = true;
  }
  const cleanupScratch = () => {
    if (ownedScratch) {
      try {
        rmSync(scratchRoot, { recursive: true, force: true });
      } catch {
        // Ignore scratch cleanup error.
      }
    }
  };
  let files: Files;
  try {
    files =
      cfg.kind === "s3"
        ? openS3Files({
            bucket: cfg.bucket,
            prefix: cfg.prefix,
            endpoint: cfg.endpoint,
            region: cfg.region,
            accessKeyId: cfg.accessKeyId,
            secretAccessKey: cfg.secretAccessKey,
            cacheDir: scratchRoot,
          })
        : openWorkloadIdentityFiles({
            baseUrl: cfg.baseUrl,
            prefix: cfg.prefix,
            tokenUrl: cfg.tokenUrl,
            tokenHeader: cfg.tokenHeader,
            cacheDir: scratchRoot,
          });
  } catch (error) {
    cleanupScratch();
    const msg = error instanceof AtomError ? error.about ?? "invalid object storage cache directory" : "invalid object storage cache directory";
    throw new CliError("settings.invalid", msg, { exitCode: EXIT_FAIL });
  }
  return {
    kind: "object",
    files,
    cleanup: cleanupScratch,
  };
}

/** Opens a directory for reading/writing archives, verifying it is a real directory owned by the current user with no symlinks. */
function checkExistingArchiveDir(dir: string, label: string): void {
  let st;
  try {
    st = lstatSync(dir);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      throw new CliError("store.failed", `${label} does not exist`, { exitCode: EXIT_FAIL });
    }
    throw new CliError("store.failed", `${label} cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliError("store.failed", `${label} is not a real directory`, { exitCode: EXIT_FAIL });
  }
  if (process.getuid && st.uid !== process.getuid()) {
    throw new CliError("store.failed", `${label} belongs to another user`, { exitCode: EXIT_FAIL });
  }
}

/**
 * CL7, CL8, G18, G19: streams a single archive from a local POSIX directory or object store,
 * verifies regular non-symlink status (on POSIX), SHA-256 digest, exact byte size, gzip-to-EOF,
 * and `TarReader` archive validity, and writes it atomically to the destination POSIX directory
 * (`0600` + `O_NOFOLLOW`) or object store (`Files.keep`).
 */
async function verifyAndCopyArchive(
  src: ArchiveEndpoint,
  dst: ArchiveEndpoint,
  ref: ArchiveRef,
  limits: { limit: number; unpackedLimit: number },
): Promise<VerifiedArchive> {
  if (!DIGEST_RE.test(ref.digest)) {
    throw new CliError("store.failed", `invalid archive digest ${JSON.stringify(ref.digest)}`, { exitCode: EXIT_FAIL });
  }

  let srcFd: number | null = null;
  let srcStreamReader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } | null = null;
  let srcInlineBytes: Uint8Array | null = null;

  if (src.kind === "dir") {
    const srcPath = join(src.dir, ref.digest);
    let srcStat;
    try {
      srcStat = lstatSync(srcPath);
    } catch (error) {
      throw new CliError("store.failed", `missing archive ${ref.digest}`, { exitCode: EXIT_FAIL, cause: error });
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      throw new CliError("store.failed", `archive ${ref.digest} is not a regular file`, { exitCode: EXIT_FAIL });
    }
    const openReadFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    try {
      srcFd = openSync(srcPath, openReadFlags);
    } catch (error) {
      throw new CliError("store.failed", `archive ${ref.digest} cannot be opened`, { exitCode: EXIT_FAIL, cause: error });
    }
  } else {
    let body: Blob | Uint8Array | ReadableStream<Uint8Array> | null;
    try {
      body = await src.files.body(ref.digest);
    } catch (error) {
      throw new CliError("store.failed", `archive ${ref.digest} could not be read from object storage`, { exitCode: EXIT_FAIL, cause: error });
    }
    if (body === null) {
      throw new CliError("store.failed", `missing archive ${ref.digest}`, { exitCode: EXIT_FAIL });
    }
    if (body instanceof Uint8Array) {
      srcInlineBytes = body;
    } else if (body instanceof Blob) {
      srcStreamReader = body.stream().getReader();
    } else {
      srcStreamReader = body.getReader();
    }
  }

  let dstPath: string | null = null;
  let tmpPath: string | null = null;
  let dstFd: number | null = null;
  let dstIncoming: Incoming | null = null;

  const openWriteFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  const gunzip = createGunzip();
  const tar = new TarReader(limits.unpackedLimit);
  const unpacked = (async () => {
    for await (const piece of gunzip) tar.push(piece as Uint8Array);
    return tar.end();
  })();
  unpacked.catch(() => {});

  try {
    if (dst.kind === "dir") {
      // Verify destination leaf is not a symlink before staging.
      dstPath = join(dst.dir, ref.digest);
      try {
        const existingDst = lstatSync(dstPath);
        if (existingDst.isSymbolicLink() || !existingDst.isFile()) {
          throw new CliError("store.failed", `destination archive ${ref.digest} is not a regular file`, { exitCode: EXIT_FAIL });
        }
      } catch (error) {
        if (error instanceof CliError) throw error;
        if ((error as { code?: unknown }).code !== "ENOENT") throw error;
      }
      tmpPath = join(dst.dir, `.tmp-${ref.digest}-${process.pid}-${randomBytes(6).toString("hex")}`);
    }

    if (srcFd !== null) {
      const fdStat = fstatSync(srcFd);
      if (!fdStat.isFile()) throw new CliError("store.failed", `archive ${ref.digest} is not a regular file`, { exitCode: EXIT_FAIL });
      if (fdStat.size > limits.limit) throw new CliError("store.failed", `archive ${ref.digest} exceeds files limit`, { exitCode: EXIT_FAIL });
      if (ref.expectedSize !== null && fdStat.size !== ref.expectedSize) {
        throw new CliError("store.failed", `archive ${ref.digest} size mismatch`, { exitCode: EXIT_FAIL });
      }
    }

    if (dst.kind === "dir") {
      dstFd = openSync(tmpPath!, openWriteFlags, 0o600);
    } else {
      dstIncoming = dst.files.begin();
    }

    const hasher = new Bun.CryptoHasher("sha256");
    let totalBytes = 0;

    const processChunk = async (chunk: Uint8Array): Promise<void> => {
      if (chunk.byteLength === 0) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > limits.limit) {
        throw new CliError("store.failed", `archive ${ref.digest} exceeds files limit`, { exitCode: EXIT_FAIL });
      }
      hasher.update(chunk);
      if (dstFd !== null) {
        for (let written = 0; written < chunk.byteLength; ) {
          written += writeSync(dstFd, chunk, written, chunk.byteLength - written);
        }
      } else if (dstIncoming !== null) {
        dstIncoming.write(chunk);
      }
      const gunzipChunk = Buffer.from(chunk);
      const fed = new Promise<void>((done, failed) => gunzip.write(gunzipChunk, err => (err ? failed(err) : done())));
      await Promise.race([fed, unpacked.then(() => {})]);
    };

    if (srcFd !== null) {
      const buf = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const n = readSync(srcFd, buf, 0, buf.length, null);
        if (n === 0) break;
        await processChunk(buf.subarray(0, n));
      }
    } else if (srcInlineBytes !== null) {
      await processChunk(srcInlineBytes);
    } else if (srcStreamReader !== null) {
      for (;;) {
        const { done, value } = await srcStreamReader.read();
        if (done) break;
        if (value) await processChunk(value);
      }
    }

    gunzip.end();
    const read = await unpacked;
    if (gunzip.bytesWritten !== totalBytes) {
      throw new CliError("store.failed", `archive ${ref.digest} has trailing bytes after gzip stream`, { exitCode: EXIT_FAIL });
    }
    const actualDigest = `sha256-${hasher.digest("hex")}`;
    if (actualDigest !== ref.digest) {
      throw new CliError("store.failed", `archive ${ref.digest} digest mismatch`, { exitCode: EXIT_FAIL });
    }
    if (ref.expectedSize !== null && totalBytes !== ref.expectedSize) {
      throw new CliError("store.failed", `archive ${ref.digest} size mismatch`, { exitCode: EXIT_FAIL });
    }
    if (ref.expectedCount !== null && read.count !== ref.expectedCount) {
      throw new CliError("store.failed", `archive ${ref.digest} file count mismatch`, { exitCode: EXIT_FAIL });
    }

    if (dst.kind === "dir") {
      fchmodSync(dstFd!, 0o600);
      fsyncSync(dstFd!);
      closeSync(dstFd!);
      dstFd = null;
      renameSync(tmpPath!, dstPath!);
    } else {
      dstIncoming!.finish();
      await dst.files.keep(dstIncoming!, ref.digest);
      dstIncoming!.drop();
      dstIncoming = null;
    }

    return { digest: ref.digest, size: totalBytes, count: read.count, held: ref.held };
  } catch (error) {
    gunzip.destroy();
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    if (tmpPath !== null) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup error.
      }
    }
    dstIncoming?.drop();
    if (error instanceof CliError) throw error;
    if (error instanceof AtomError) {
      throw new CliError("store.failed", `archive ${ref.digest} failed validation (${error.code})`, { exitCode: EXIT_FAIL, cause: error });
    }
    throw new CliError("store.failed", `archive ${ref.digest} is corrupt or unreadable`, { exitCode: EXIT_FAIL, cause: error });
  } finally {
    if (srcFd !== null) {
      try {
        closeSync(srcFd);
      } catch {
        // Ignore close error.
      }
    }
    if (srcStreamReader !== null) {
      await srcStreamReader.cancel().catch(() => {});
    }
  }
}

function syncDirBestEffort(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems disallow directory fsync.
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Resolves whether `typeName` extends `registry.version` (`G2`) using a pre-collected map of
 * type atoms (`name -> extends`) from the snapshot.
 */
function extendsRegistryVersion(typeName: string, extendsByType: ReadonlyMap<string, string | null>): boolean {
  if (typeName === VERSION_BASE) return true;
  const seen = new Set<string>();
  let current: string | null = typeName;
  for (let depth = 0; current !== null && depth <= TYPE_CHAIN_MAX; depth++) {
    if (current === VERSION_BASE) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    current = extendsByType.get(current) ?? null;
  }
  return false;
}

/** Extracts `doc.files` archive references from a candidate published version row. */
function extractVersionFileRefs(doc: JsonObject): Array<{ digest: string; size: number | null; count: number | null }> {
  const files = doc.files;
  if (typeof files !== "object" || files === null || Array.isArray(files)) return [];
  const out: Array<{ digest: string; size: number | null; count: number | null }> = [];
  for (const entry of Object.values(files)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.digest !== "string") continue;
    if (!DIGEST_RE.test(rec.digest)) {
      throw new CliError("store.failed", `malformed archive digest in version doc: ${JSON.stringify(rec.digest)}`, { exitCode: EXIT_FAIL });
    }
    const size = typeof rec.size === "number" && Number.isSafeInteger(rec.size) && rec.size >= 0 ? rec.size : null;
    const count = typeof rec.count === "number" && Number.isSafeInteger(rec.count) && rec.count >= 0 ? rec.count : null;
    out.push({ digest: rec.digest, size, count });
  }
  return out;
}

/** Computes non-withdrawn published version archive references from collected registry/type metadata. */
function collectActiveArchiveRefs(
  typesExtends: ReadonlyMap<string, string | null>,
  withdrawnByEntry: ReadonlyMap<Id, Set<string>>,
  versionCandidates: ReadonlyArray<{ entryId: Id; name: string; type: string; doc: JsonObject }>,
): Map<string, ArchiveRef> {
  const refs = new Map<string, ArchiveRef>();
  for (const v of versionCandidates) {
    if (!extendsRegistryVersion(v.type, typesExtends)) continue;
    if (withdrawnByEntry.get(v.entryId)?.has(v.name)) continue;
    for (const f of extractVersionFileRefs(v.doc)) {
      const prev = refs.get(f.digest);
      if (prev === undefined) {
        refs.set(f.digest, { digest: f.digest, expectedSize: f.size, expectedCount: f.count, held: 1 });
      } else {
        if (prev.expectedSize !== null && f.size !== null && prev.expectedSize !== f.size) {
          throw new CliError("store.failed", `inconsistent size for archive ${f.digest}`, { exitCode: EXIT_FAIL });
        }
        if (prev.expectedCount !== null && f.count !== null && prev.expectedCount !== f.count) {
          throw new CliError("store.failed", `inconsistent file count for archive ${f.digest}`, { exitCode: EXIT_FAIL });
        }
        prev.expectedSize = prev.expectedSize ?? f.size;
        prev.expectedCount = prev.expectedCount ?? f.count;
        prev.held++;
      }
    }
  }
  return refs;
}

/**
 * Formats an atom row as a canonical single-line NDJSON object without re-serializing `doc`/`config`
 * so key order, numeric form, and byte sizes (`R5`, `CL2`) survive verbatim.
 */
function formatAtomLine(row: ExportRow): string {
  return (
    `{"kind":"atom","id":${JSON.stringify(row.id)},"parent_id":${JSON.stringify(row.parent_id)},` +
    `"doc":${row.doc},"config":${row.config === null ? "null" : row.config},` +
    `"urn":${JSON.stringify(row.urn)},"revision":${row.revision},` +
    `"created_at":${JSON.stringify(row.created_at)},"updated_at":${JSON.stringify(row.updated_at)},` +
    `"created_by":${JSON.stringify(row.created_by)},"updated_by":${JSON.stringify(row.updated_by)}` +
    // AG12: the agent beside its owner, only where an agent wrote, so that what no agent wrote is written as before.
    (row.created_via == null ? "" : `,"created_via":${JSON.stringify(row.created_via)}`) +
    (row.updated_via == null ? "" : `,"updated_via":${JSON.stringify(row.updated_via)}`) +
    // GR1 (Format 17): internal `text_by` (including `""` for system writer) and `text_via`, omitted when null.
    (row.text_by == null ? "" : `,"text_by":${JSON.stringify(row.text_by)}`) +
    (row.text_via == null ? "" : `,"text_via":${JSON.stringify(row.text_via)}`) +
    `}\n`
  );
}

/** Opens an atomic 0600 `O_NOFOLLOW` writer for `--out <file>`, resolving OS directory links (e.g. `/tmp`) while refusing a symlink output leaf. */
function openAtomicOutFile(filePath: string): {
  write: (chunk: string) => void;
  commit: () => void;
  abort: () => void;
  target: string;
} {
  const resolved = resolve(filePath);
  const rawParent = dirname(resolved);
  let parentStat;
  try {
    parentStat = statSync(rawParent);
  } catch (error) {
    throw new CliError("settings.invalid", `output directory ${rawParent} does not exist`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (!parentStat.isDirectory()) {
    throw new CliError("settings.invalid", `output directory ${rawParent} is not a directory`, { exitCode: EXIT_FAIL });
  }
  const realParent = realpathSync(rawParent);
  const target = join(realParent, basename(resolved));
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new CliError("settings.invalid", `output path ${target} is not a regular file`, { exitCode: EXIT_FAIL });
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }

  const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const openFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | null = openSync(tmp, openFlags, 0o600);
  return {
    target: resolved,
    write(chunk: string) {
      const bytes = Buffer.from(chunk, "utf8");
      for (let off = 0; off < bytes.length; ) {
        off += writeSync(fd!, bytes, off, bytes.length - off);
      }
    },
    commit() {
      // Re-verify target leaf is still not a symlink before renaming over it.
      try {
        const existing = lstatSync(target);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new CliError("settings.invalid", `output path ${target} is not a regular file`, { exitCode: EXIT_FAIL });
        }
      } catch (error) {
        if ((error as { code?: unknown }).code !== "ENOENT") throw error;
      }
      fchmodSync(fd!, 0o600);
      fsyncSync(fd!);
      closeSync(fd!);
      fd = null;
      renameSync(tmp, target);
      syncDirBestEffort(realParent);
    },
    abort() {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error on cleanup.
        }
        fd = null;
      }
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup error.
      }
    },
  };
}

/** Opens a kernel for export/import, never echoing `--store-file` or PostgreSQL URLs in failure messages. */
async function openKernelForTarget(target: ResolvedTarget): Promise<Kernel> {
  try {
    return await Kernel.open(target.store);
  } catch (error) {
    if (target.fromStoreFile || target.isPostgres) {
      const code = error instanceof AtomError ? error.code : "store.failed";
      throw new CliError(code, "store cannot be opened", { exitCode: EXIT_FAIL });
    }
    throw error;
  }
}

/**
 * CL6, CL7 (ST8): exports a live SQLite store as streaming NDJSON from one `reading()` snapshot,
 * optionally copying verified non-withdrawn registry archives to `--archives <dir>`.
 */
export async function exportStore(opts: ExportCommandOptions): Promise<ExportResult> {
  const outToStdout = opts.out === undefined || opts.out === "-";
  if (outToStdout && opts.json) {
    throw new CliError("input.invalid", "--json requires --out <file> so the summary does not mix with the NDJSON stream", {
      exitCode: EXIT_USAGE,
    });
  }

  const target = await resolveStoreTarget("export", opts);
  const storeLabel = target.fromStoreFile || target.isPostgres ? "store" : `store ${target.store}`;
  const archivesOutDir = opts.archives !== undefined ? validateArchiveDirArg(opts.archives) : null;
  if (archivesOutDir !== null && !isObjectFilesUrl(archivesOutDir)) {
    ensurePrivateDir(archivesOutDir);
  }

  // Ensure a source SQLite store exists before opening so `export` never creates an empty file by mistake.
  if (!target.isPostgres) {
    let storeStat;
    try {
      storeStat = lstatSync(target.store);
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") {
        throw new CliError("store.failed", `${storeLabel} does not exist`, { exitCode: EXIT_FAIL });
      }
      throw new CliError("store.failed", `${storeLabel} cannot be inspected`, { exitCode: EXIT_FAIL, cause: error });
    }
    if (storeStat.isSymbolicLink() || !storeStat.isFile()) {
      throw new CliError("store.failed", `${storeLabel} is not a regular file`, { exitCode: EXIT_FAIL });
    }
  }

  const limits = readFilesLimits(opts.env);
  const kernel = await openKernelForTarget(target);
  let fileSink: ReturnType<typeof openAtomicOutFile> | null = null;

  try {
    fileSink = outToStdout ? null : openAtomicOutFile(opts.out!);
    const emit = async (line: string): Promise<void> => {
      if (fileSink !== null) fileSink.write(line);
      else if (opts.writeStdout) await opts.writeStdout(line);
      else await writeWithBackpressure(process.stdout, line);
    };

    const hasher = new Bun.CryptoHasher("sha256");
    let atomCount = 0;
    let linkCount = 0;
    const exportedIds = new Set<Id>();
    const blockedLinkFolderIds = new Set<Id>();
    const blockedLinkIds = new Set<Id>();

    // Collect metadata inside the SAME reading() snapshot to identify excluded secret folders,
    // governed-secret grant lists, and non-withdrawn registry versions.
    const typesExtends = new Map<string, string | null>();
    const withdrawnByEntry = new Map<Id, Set<string>>();
    const versionCandidates: Array<{ entryId: Id; name: string; type: string; doc: JsonObject }> = [];

    const exportedAt = (opts.now ? opts.now() : new Date()).toISOString();

    const excludedPaths: string[] = [];
    let rbacPlace: { id: Id; path: string } | null = null;
    let rbacPrefix: string | null = null;
    let typesPlace: { id: Id; path: string } | null = null;
    let registryPrefix: string | null = null;
    const grantListExcluded = new Map<Id, boolean>();

    const isExcludedDescendantPath = (p: string): boolean => excludedPaths.some(fp => p.startsWith(fp + SEPARATOR));
    // W14 `governedSecret`: grant lists on the secret/recoveries folder itself OR any descendant are excluded.
    const isAtOrUnderExcludedPath = (p: string): boolean => excludedPaths.some(fp => p === fp || p.startsWith(fp + SEPARATOR));

    await kernel.exportSnapshot(
      async (meta: ExportMeta, tx) => {
        const byUrn = await tx.placesByUrn([...BLOCKED_LINK_URN_SET, ...meta.unindexed]);
        for (const urn of EXCLUDED_FOLDER_URNS) {
          const place = byUrn.get(urn);
          if (place !== undefined) {
            excludedPaths.push(place.path);
            blockedLinkFolderIds.add(place.id);
          }
        }
        for (const urn of meta.unindexed) {
          const place = byUrn.get(urn);
          if (place !== undefined) blockedLinkFolderIds.add(place.id);
        }
        rbacPlace = byUrn.get("rbac") ?? null;
        if (rbacPlace !== null) blockedLinkFolderIds.add(rbacPlace.id);
        rbacPrefix = rbacPlace !== null ? rbacPlace.path + SEPARATOR : null;
        typesPlace = await tx.placeByUrn("types");
        const registryPlace = await tx.placeByUrn("registry");
        registryPrefix = registryPlace !== null ? registryPlace.path + SEPARATOR : null;

        const headerLine = `${JSON.stringify({
          kind: "header",
          version: STREAM_VERSION,
          format: meta.format,
          seed_revision: meta.seed_revision,
          exported_at: exportedAt,
          unindexed: [...meta.unindexed].sort(),
        })}\n`;
        hasher.update(headerLine);
        await emit(headerLine);
      },
      async (row: ExportRow, tx) => {
        // Exclude strict descendants of W14 secret folders and system/recoveries, keeping the empty folder shells.
        if (isExcludedDescendantPath(row.path)) return;

        // Exclude any atom.rbac grant list (and its child grants) governing an excluded folder or descendant.
        if (rbacPlace !== null && rbacPrefix !== null && row.path.startsWith(rbacPrefix)) {
          const rest = row.path.slice(rbacPrefix.length);
          const sepIdx = rest.indexOf(SEPARATOR);
          const listId = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
          let excluded = grantListExcluded.get(listId);
          if (excluded === undefined) {
            let governedId: Id | null = null;
            if (listId === row.id) {
              governedId = row.type === GRANT_LIST ? row.name : null;
            } else {
              const listPlace = await tx.place(listId);
              governedId = listPlace !== null && listPlace.type === GRANT_LIST ? listPlace.name : null;
            }
            excluded = false;
            if (governedId !== null) {
              const targetPlace = await tx.place(governedId);
              excluded = targetPlace !== null && isAtOrUnderExcludedPath(targetPlace.path);
            }
            grantListExcluded.set(listId, excluded);
          }
          if (excluded) return;
        }

        // Collect type `extends` and registry version metadata while streaming for `--archives`.
        if (archivesOutDir !== null) {
          if (typesPlace !== null && row.parent_id === typesPlace.id && row.type === "atom.type") {
            const doc = JSON.parse(row.doc) as JsonObject;
            typesExtends.set(row.name, typeof doc.extends === "string" ? doc.extends : null);
          } else if (registryPrefix !== null && row.path.startsWith(registryPrefix)) {
            // Relative depth under `registry`: scope (1), entry (2), version or mark (3).
            const rel = row.path.slice(registryPrefix.length).split(SEPARATOR);
            if (rel.length === 3 && row.parent_id !== null) {
              if (row.type === "registry.mark" && row.name.startsWith("withdrawn:")) {
                let set = withdrawnByEntry.get(row.parent_id);
                if (set === undefined) {
                  set = new Set<string>();
                  withdrawnByEntry.set(row.parent_id, set);
                }
                set.add(row.name.slice("withdrawn:".length));
              } else {
                versionCandidates.push({
                  entryId: row.parent_id,
                  name: row.name,
                  type: row.type,
                  doc: JSON.parse(row.doc) as JsonObject,
                });
              }
            }
          }
        }

        const line = formatAtomLine(row);
        hasher.update(line);
        await emit(line);
        exportedIds.add(row.id);
        if (FIXED_TYPES.has(row.type) || isBlockedLinkPath(row.path, blockedLinkFolderIds)) {
          blockedLinkIds.add(row.id);
        }
        atomCount++;
      },
      async (link: ExportLinkRow) => {
        if (link.from === link.to) return;
        if (!exportedIds.has(link.from) || !exportedIds.has(link.to)) return;
        if (blockedLinkIds.has(link.from) || blockedLinkIds.has(link.to)) return;
        if (
          link.key.length === 0 ||
          !link.key.isWellFormed() ||
          link.key.includes("\u0000") ||
          linkUtf8.encode(link.key).length > LINK_KEY_MAX_BYTES ||
          link.key !== fold(link.key)
        ) {
          return;
        }
        const line = `${JSON.stringify({ kind: "link", from: link.from, key: link.key, to: link.to })}\n`;
        hasher.update(line);
        await emit(line);
        linkCount++;
      },
    );

    const sha256 = hasher.digest("hex");
    const trailerObj =
      linkCount > 0 ? { kind: "trailer", count: atomCount, link_count: linkCount, sha256 } : { kind: "trailer", count: atomCount, sha256 };
    const trailerLine = `${JSON.stringify(trailerObj)}\n`;
    await emit(trailerLine);

    let archiveCount = 0;
    if (archivesOutDir !== null) {
      const refs = collectActiveArchiveRefs(typesExtends, withdrawnByEntry, versionCandidates);
      if (refs.size > 0) {
        if (target.filesDir === null) {
          throw new CliError("settings.invalid", "AVIOOS_FILES is required with --archives when exporting a PostgreSQL store", { exitCode: EXIT_FAIL });
        }
        let srcEndpoint: ArchiveEndpoint | null = null;
        let dstEndpoint: ArchiveEndpoint | null = null;
        try {
          srcEndpoint = openArchiveEndpoint(target.filesDir, opts.env, "read", "source files directory");
          dstEndpoint = openArchiveEndpoint(archivesOutDir, opts.env, "write", "--archives destination");
          for (const ref of refs.values()) {
            await verifyAndCopyArchive(srcEndpoint, dstEndpoint, ref, limits);
            archiveCount++;
          }
          if (dstEndpoint.kind === "dir") syncDirBestEffort(dstEndpoint.dir);
        } finally {
          srcEndpoint?.cleanup?.();
          dstEndpoint?.cleanup?.();
        }
      }
    }

    fileSink?.commit();
    return { atoms: atomCount, links: linkCount, archives: archiveCount, sha256, out: fileSink ? fileSink.target : null };
  } catch (error) {
    fileSink?.abort();
    throw error;
  } finally {
    await kernel.close();
  }
}

/** Streams lines (with their raw `\n` terminator preserved) from a regular file fd starting at byte 0 with bounded line length. */
async function* readLinesFromFd(fd: number): AsyncGenerator<{ rawWithNl: Buffer; text: string }> {
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);
  let pending: Buffer = Buffer.alloc(0);
  let position = 0;

  for (;;) {
    const n = readSync(fd, chunkBuf, 0, chunkBuf.length, position);
    if (n === 0) break;
    position += n;
    const next = pending.length === 0 ? Buffer.from(chunkBuf.subarray(0, n)) : Buffer.concat([pending, chunkBuf.subarray(0, n)]);
    let start = 0;
    for (;;) {
      const nl = next.indexOf(0x0a, start);
      if (nl === -1) break;
      const lineLen = nl - start + 1;
      if (lineLen > MAX_LINE_BYTES) {
        throw new CliError("store.failed", "export stream line exceeds maximum size", { exitCode: EXIT_FAIL });
      }
      const rawWithNl = next.subarray(start, nl + 1);
      const trimmedEnd = nl > start && next[nl - 1] === 0x0d ? nl - 1 : nl;
      const text = next.subarray(start, trimmedEnd).toString("utf8");
      yield { rawWithNl, text };
      start = nl + 1;
    }
    pending = start === next.length ? Buffer.alloc(0) : Buffer.from(next.subarray(start));
    if (pending.length > MAX_LINE_BYTES) {
      throw new CliError("store.failed", "export stream line exceeds maximum size", { exitCode: EXIT_FAIL });
    }
  }

  if (pending.length > 0) {
    // Line without trailing newline at EOF.
    const text = pending.toString("utf8");
    yield { rawWithNl: pending, text };
  }
}

/** Opens an existing file or spools stdin to a private 0600 temp file so Pass 1 + Pass 2 stream cleanly. */
async function prepareImportInput(
  inPath: string | undefined,
  stdinBytes: Uint8Array | undefined,
): Promise<{ path: string; cleanup: (() => void) | null }> {
  if (inPath !== undefined && inPath !== "-") {
    return { path: resolve(inPath), cleanup: null };
  }
  const tmpPath = join(tmpdir(), `avioos-import-${process.pid}-${randomBytes(8).toString("hex")}.ndjson`);
  const openWriteFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  let wfd: number | null = openSync(tmpPath, openWriteFlags, 0o600);
  const cleanup = () => {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error.
    }
  };
  try {
    if (stdinBytes !== undefined) {
      for (let off = 0; off < stdinBytes.length; ) {
        off += writeSync(wfd, stdinBytes, off, stdinBytes.length - off);
      }
    } else {
      for await (const chunk of process.stdin) {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
        for (let off = 0; off < buf.length; ) {
          off += writeSync(wfd, buf, off, buf.length - off);
        }
      }
    }
    closeSync(wfd);
    wfd = null;
    return { path: tmpPath, cleanup };
  } catch (error) {
    if (wfd !== null) {
      try {
        closeSync(wfd);
      } catch {
        // Ignore close error.
      }
    }
    cleanup();
    throw error;
  }
}

interface ParsedHeader {
  format: number;
  seed_revision: number | null;
  unindexed: string[];
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validIdField(v: unknown, label: string): string {
  if (typeof v !== "string" || v.length === 0 || !v.isWellFormed() || v.includes("\u0000") || v.includes(SEPARATOR)) {
    throw new CliError("store.failed", `${label}: invalid atom id`, { exitCode: EXIT_FAIL });
  }
  if (Buffer.byteLength(v, "utf8") > ID_BYTES) {
    throw new CliError("store.failed", `${label}: atom id exceeds ${ID_BYTES} bytes`, { exitCode: EXIT_FAIL });
  }
  return v;
}

function validTextField(v: unknown, label: string): string {
  if (typeof v !== "string" || v.length === 0 || !v.isWellFormed() || v.includes("\u0000") || Buffer.byteLength(v, "utf8") > NAME_LIMIT) {
    throw new CliError("store.failed", `${label}: invalid text`, { exitCode: EXIT_FAIL });
  }
  return v;
}

function validNullableTextField(v: unknown, label: string): string | null {
  if (v === null) return null;
  return validTextField(v, label);
}

/** GR1 (Format 17): `text_by` accepts `null` (pre-17 or no text), `""` (system writer), or a non-empty valid user ID. */
function validNullableTextByField(v: unknown, label: string): string | null {
  if (v === null) return null;
  if (v === "") return "";
  return validTextField(v, label);
}

function parseHeaderLine(text: string): ParsedHeader {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new CliError("store.failed", "invalid export header JSON", { exitCode: EXIT_FAIL });
  }
  if (!isPlainObj(obj) || obj.kind !== "header") {
    throw new CliError("store.failed", "export stream must begin with a header line", { exitCode: EXIT_FAIL });
  }
  if (obj.version !== STREAM_VERSION) {
    throw new CliError("store.failed", `unsupported export version ${String(obj.version)}`, { exitCode: EXIT_FAIL });
  }
  if (typeof obj.format !== "number" || !Number.isInteger(obj.format) || obj.format < 1) {
    throw new CliError("store.failed", "invalid format in export header", { exitCode: EXIT_FAIL });
  }
  if (obj.format > FORMAT) {
    throw new CliError("store.too_new", `export has format ${obj.format}; this Atom reads up to ${FORMAT}`, { exitCode: EXIT_FAIL });
  }
  let seed_revision: number | null = null;
  if (obj.seed_revision !== null && obj.seed_revision !== undefined) {
    if (typeof obj.seed_revision !== "number" || !Number.isSafeInteger(obj.seed_revision) || obj.seed_revision < 0) {
      throw new CliError("store.failed", "invalid seed_revision in export header", { exitCode: EXIT_FAIL });
    }
    seed_revision = obj.seed_revision;
  }
  if (!Array.isArray(obj.unindexed) || obj.unindexed.length > MAX_UNINDEXED) {
    throw new CliError("store.failed", "invalid unindexed list in export header", { exitCode: EXIT_FAIL });
  }
  const unindexed: string[] = [];
  for (const entry of obj.unindexed) {
    unindexed.push(validTextField(entry, "header.unindexed"));
  }
  return { format: obj.format, seed_revision, unindexed: [...new Set(unindexed)].sort() };
}

interface ParsedAtomLine {
  id: string;
  parent_id: string | null;
  docObj: JsonObject;
  name: string;
  type: string;
  system: number;
  docJson: string;
  configJson: string | null;
  urn: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  created_via: string | null;
  updated_via: string | null;
  text_by: string | null;
  text_via: string | null;
}

function parseAndValidateAtomLine(obj: Record<string, unknown>): ParsedAtomLine {
  const id = validIdField(obj.id, "atom.id");
  const parent_id = obj.parent_id === null ? null : validIdField(obj.parent_id, "atom.parent_id");

  let said;
  let configJson: string | null;
  let urn: string | null;
  try {
    said = readDoc(obj.doc);
    configJson = readConfig(obj.config);
    urn = readUrn(obj.urn);
  } catch (error) {
    const code = error instanceof AtomError ? error.code : "invalid";
    throw new CliError("store.failed", `atom ${id} failed ST16 validation (${code})`, { exitCode: EXIT_FAIL, cause: error });
  }

  // P15: grant size limit.
  if ((said.type === GRANT_TO_USER || said.type === GRANT_TO_GROUP) && Buffer.byteLength(said.json, "utf8") > GRANT_LIMIT) {
    throw new CliError("store.failed", `atom ${id} exceeds grant size limit (${GRANT_LIMIT} bytes)`, { exitCode: EXIT_FAIL });
  }

  if (typeof obj.revision !== "number" || !Number.isSafeInteger(obj.revision) || obj.revision < 1) {
    throw new CliError("store.failed", `atom ${id} has invalid revision`, { exitCode: EXIT_FAIL });
  }
  const created_at = validTextField(obj.created_at, `atom ${id} created_at`);
  const updated_at = validTextField(obj.updated_at, `atom ${id} updated_at`);
  const created_by = validNullableTextField(obj.created_by, `atom ${id} created_by`);
  const updated_by = validNullableTextField(obj.updated_by, `atom ${id} updated_by`);
  // AG12: absent where no agent wrote it, and in an export written before agents.
  const created_via = obj.created_via === undefined ? null : validNullableTextField(obj.created_via, `atom ${id} created_via`);
  const updated_via = obj.updated_via === undefined ? null : validNullableTextField(obj.updated_via, `atom ${id} updated_via`);
  // GR1 (Format 17): absent in exports written before format 17; `""` means written by the system.
  const text_by = obj.text_by === undefined ? null : validNullableTextByField(obj.text_by, `atom ${id} text_by`);
  const text_via = obj.text_via === undefined ? null : validNullableTextField(obj.text_via, `atom ${id} text_via`);

  return {
    id,
    parent_id,
    docObj: obj.doc as JsonObject,
    name: said.name,
    type: said.type,
    system: said.system ? 1 : 0,
    docJson: said.json,
    configJson,
    urn,
    revision: obj.revision,
    created_at,
    updated_at,
    created_by,
    updated_by,
    created_via,
    updated_via,
    text_by,
    text_via,
  };
}

function parseAndValidateLinkLine(obj: Record<string, unknown>): ExportLinkRow {
  const from = validIdField(obj.from, "link.from");
  const to = validIdField(obj.to, "link.to");
  if (typeof obj.key !== "string" || !obj.key.isWellFormed() || obj.key.includes("\u0000")) {
    throw new CliError("store.failed", "link.key: invalid link key", { exitCode: EXIT_FAIL });
  }
  return { from, key: obj.key, to };
}

function verifyTrailerLine(
  obj: Record<string, unknown>,
  expectedCount: number,
  expectedSha256: string,
  expectedLinkCount: number,
): string {
  if (typeof obj.count !== "number" || !Number.isSafeInteger(obj.count) || obj.count !== expectedCount) {
    throw new CliError("store.failed", "export trailer count mismatch", { exitCode: EXIT_FAIL });
  }
  if (obj.link_count !== undefined) {
    if (typeof obj.link_count !== "number" || !Number.isSafeInteger(obj.link_count) || obj.link_count !== expectedLinkCount) {
      throw new CliError("store.failed", "export trailer link_count mismatch", { exitCode: EXIT_FAIL });
    }
  } else if (expectedLinkCount > 0) {
    throw new CliError("store.failed", "export trailer missing link_count", { exitCode: EXIT_FAIL });
  }
  if (typeof obj.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(obj.sha256)) {
    throw new CliError("store.failed", "export trailer has invalid sha256", { exitCode: EXIT_FAIL });
  }
  const a = Buffer.from(obj.sha256, "hex");
  const b = Buffer.from(expectedSha256, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new CliError("store.failed", "export stream integrity check failed (sha256 mismatch)", { exitCode: EXIT_FAIL });
  }
  return obj.sha256;
}

/**
 * Pass 1 (pre-lock): verifies the entire NDJSON stream on a single open `O_NOFOLLOW` fd (header,
 * SHA-256 trailer, parent-before-child ST16 invariants, anti-smuggling, and GR1 link checks) and
 * collects non-withdrawn registry archive references so `--archives` can be verified and copied to
 * `AVIOOS_FILES` *before* acquiring the store write lock (CL6, CL7).
 */
async function preverifyStream(
  fd: number,
  collectArchives: boolean,
): Promise<{
  header: ParsedHeader;
  atomCount: number;
  linkCount: number;
  sha256: string;
  archiveRefs: Map<string, ArchiveRef>;
}> {
  const hasher = new Bun.CryptoHasher("sha256");
  let header: ParsedHeader | null = null;
  let trailerSeen = false;
  let linksStarted = false;
  let verifiedSha = "";
  let atomCount = 0;
  let linkCount = 0;

  // Minimal per-atom metadata tracked for parent-before-child, depth, uniqueness, P13/P16, and anti-smuggling.
  const byId = new Map<Id, { path: string; type: string }>();
  const siblings = new Set<string>();
  const urns = new Set<string>();
  const groupGrantsByList = new Map<Id, number>();
  const excludedFolderIds = new Set<Id>();
  const blockedLinkFolderIds = new Set<Id>();
  const grantListTargets: Array<{ id: Id; governedId: Id }> = [];
  let rbacId: Id | null = null;
  let typesId: Id | null = null;
  let registryPathPrefix: string | null = null;

  const typesExtends = new Map<string, string | null>();
  const withdrawnByEntry = new Map<Id, Set<string>>();
  const versionCandidates: Array<{ entryId: Id; name: string; type: string; doc: JsonObject }> = [];

  for await (const { rawWithNl, text } of readLinesFromFd(fd)) {
    if (trailerSeen) {
      if (text.trim() === "") continue;
      throw new CliError("store.failed", "unexpected trailing data after export trailer", { exitCode: EXIT_FAIL });
    }
    if (header === null) {
      header = parseHeaderLine(text);
      hasher.update(rawWithNl);
      continue;
    }

    let obj: unknown;
    try {
      obj = JSON.parse(text);
    } catch {
      throw new CliError("store.failed", "invalid JSON in export stream", { exitCode: EXIT_FAIL });
    }
    if (!isPlainObj(obj) || typeof obj.kind !== "string") {
      throw new CliError("store.failed", "malformed record in export stream", { exitCode: EXIT_FAIL });
    }

    if (obj.kind === "trailer") {
      verifiedSha = verifyTrailerLine(obj, atomCount, hasher.digest("hex"), linkCount);
      trailerSeen = true;
      continue;
    }

    if (obj.kind === "link") {
      linksStarted = true;
      hasher.update(rawWithNl);
      const link = parseAndValidateLinkLine(obj);
      // Refuse ends under rbac, SECRET_FOLDERS, or recoveries by code (never by header.unindexed).
      for (const endId of [link.from, link.to]) {
        const meta = byId.get(endId);
        if (meta !== undefined && (FIXED_TYPES.has(meta.type) || isBlockedLinkPath(meta.path, blockedLinkFolderIds))) {
          throw new CliError("store.failed", `link references blocked atom ${endId} under rbac or excluded folder`, {
            exitCode: EXIT_FAIL,
          });
        }
      }
      linkCount++;
      continue;
    }

    if (obj.kind !== "atom") {
      throw new CliError("store.failed", `unknown record kind ${JSON.stringify(obj.kind)} in export stream`, { exitCode: EXIT_FAIL });
    }

    if (linksStarted) {
      throw new CliError("store.failed", "export stream must list all atoms before links", { exitCode: EXIT_FAIL });
    }

    hasher.update(rawWithNl);
    const parsed = parseAndValidateAtomLine(obj);

    if (byId.has(parsed.id)) {
      throw new CliError("store.failed", `duplicate atom id ${parsed.id}`, { exitCode: EXIT_FAIL });
    }
    let parentPath: string | null = null;
    let parentType: string | null = null;
    if (parsed.parent_id !== null) {
      const parent = byId.get(parsed.parent_id);
      if (parent === undefined) {
        throw new CliError("store.failed", `atom ${parsed.id} references missing or out-of-order parent ${parsed.parent_id}`, {
          exitCode: EXIT_FAIL,
        });
      }
      parentPath = parent.path;
      parentType = parent.type;
      // CL6 anti-smuggling: reject any atom whose ancestor is a W14 secret folder or system/recoveries.
      for (const seg of parent.path.split(SEPARATOR)) {
        if (excludedFolderIds.has(seg)) {
          throw new CliError("store.failed", `atom ${parsed.id} lies inside an excluded secret or recoveries folder`, {
            exitCode: EXIT_FAIL,
          });
        }
      }
    }

    const path = pathUnder(parentPath, parsed.id);
    if (levelOf(path) > DEPTH_LIMIT) {
      throw new CliError("store.failed", `atom ${parsed.id} exceeds depth limit ${DEPTH_LIMIT}`, { exitCode: EXIT_FAIL });
    }

    const sibKey = `${parsed.parent_id ?? ""}\0${parsed.name}`;
    if (siblings.has(sibKey)) {
      throw new CliError("store.failed", `duplicate sibling name ${JSON.stringify(parsed.name)}`, { exitCode: EXIT_FAIL });
    }
    siblings.add(sibKey);

    if (parsed.urn !== null) {
      if (urns.has(parsed.urn)) {
        throw new CliError("store.failed", `duplicate urn ${JSON.stringify(parsed.urn)}`, { exitCode: EXIT_FAIL });
      }
      urns.add(parsed.urn);
      if (EXCLUDED_URN_SET.has(parsed.urn)) excludedFolderIds.add(parsed.id);
      if (BLOCKED_LINK_URN_SET.has(parsed.urn)) blockedLinkFolderIds.add(parsed.id);
      if (parsed.urn === "rbac") rbacId = parsed.id;
      if (parsed.urn === "types") typesId = parsed.id;
      if (parsed.urn === "registry") registryPathPrefix = path + SEPARATOR;
    }

    // P16: grant lists live directly under `rbac`, and grants directly under a grant list.
    if (parsed.type === GRANT_LIST) {
      if (rbacId === null || parsed.parent_id !== rbacId) {
        throw new CliError("store.failed", `grant list ${parsed.id} must lie directly under rbac`, { exitCode: EXIT_FAIL });
      }
      grantListTargets.push({ id: parsed.id, governedId: parsed.name });
    } else if (FIXED_TYPES.has(parsed.type)) {
      if (parentType !== GRANT_LIST) {
        throw new CliError("store.failed", `grant ${parsed.id} must lie inside a grant list`, { exitCode: EXIT_FAIL });
      }
      // P13: at most GROUP_GRANTS_LIMIT grants to groups per list.
      if (parsed.type === GRANT_TO_GROUP && parsed.parent_id !== null) {
        const count = (groupGrantsByList.get(parsed.parent_id) ?? 0) + 1;
        if (count > GROUP_GRANTS_LIMIT) {
          throw new CliError("store.failed", `grant list ${parsed.parent_id} exceeds ${GROUP_GRANTS_LIMIT} group grants`, {
            exitCode: EXIT_FAIL,
          });
        }
        groupGrantsByList.set(parsed.parent_id, count);
      }
    }

    byId.set(parsed.id, { path, type: parsed.type });
    atomCount++;

    if (collectArchives) {
      if (typesId !== null && parsed.parent_id === typesId && parsed.type === "atom.type") {
        typesExtends.set(parsed.name, typeof parsed.docObj.extends === "string" ? parsed.docObj.extends : null);
      } else if (registryPathPrefix !== null && path.startsWith(registryPathPrefix) && parsed.parent_id !== null) {
        const rel = path.slice(registryPathPrefix.length).split(SEPARATOR);
        if (rel.length === 3) {
          if (parsed.type === "registry.mark" && parsed.name.startsWith("withdrawn:")) {
            let set = withdrawnByEntry.get(parsed.parent_id);
            if (set === undefined) {
              set = new Set<string>();
              withdrawnByEntry.set(parsed.parent_id, set);
            }
            set.add(parsed.name.slice("withdrawn:".length));
          } else {
            versionCandidates.push({
              entryId: parsed.parent_id,
              name: parsed.name,
              type: parsed.type,
              doc: parsed.docObj,
            });
          }
        }
      }
    }
  }

  if (header === null || !trailerSeen) {
    throw new CliError("store.failed", "truncated export stream: missing trailer", { exitCode: EXIT_FAIL });
  }

  // W14 / CL6 anti-smuggling: reject any grant list governing an excluded secret/recoveries folder.
  for (const g of grantListTargets) {
    if (excludedFolderIds.has(g.governedId)) {
      throw new CliError("store.failed", `grant list ${g.id} governs an excluded secret or recoveries folder`, { exitCode: EXIT_FAIL });
    }
  }

  const archiveRefs = collectArchives ? collectActiveArchiveRefs(typesExtends, withdrawnByEntry, versionCandidates) : new Map<string, ArchiveRef>();
  return { header, atomCount, linkCount, sha256: verifiedSha, archiveRefs };
}

/**
 * CL6, CL7 (ST8): verifies a streaming NDJSON export, copies verified `--archives` into the target
 * store's `AVIOOS_FILES` before acquiring the store write lock, and atomically bulk-loads all atoms
 * (plus `registry.archive` records) into an empty target store.
 */
export async function importStore(opts: ImportCommandOptions): Promise<ImportResult> {
  const target = await resolveStoreTarget("import", opts);
  const storeLabel = target.fromStoreFile || target.isPostgres ? "target store" : `target store ${target.store}`;
  const archivesInDir = opts.archives !== undefined ? validateArchiveDirArg(opts.archives) : null;
  if (archivesInDir !== null && !isObjectFilesUrl(archivesInDir)) {
    checkExistingArchiveDir(archivesInDir, "--archives directory");
  }

  const limits = readFilesLimits(opts.env);
  const prepared = await prepareImportInput(opts.inPath, opts.stdinBytes);
  const inputFilePath = prepared.path;
  const cleanupSpool = prepared.cleanup;

  // Keep ONE regular-file `O_NOFOLLOW | O_NONBLOCK` fd open across Pass 1 and Pass 2 (prevents path-swap TOCTOU).
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let inputFd: number | null = null;
  try {
    try {
      inputFd = openSync(inputFilePath, openFlags);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ELOOP") throw new CliError("settings.invalid", "--in must not be a symbolic link", { exitCode: EXIT_FAIL });
      if (code === "ENOENT") throw new CliError("settings.invalid", `--in file ${inputFilePath} does not exist`, { exitCode: EXIT_FAIL });
      throw new CliError("store.failed", `--in file ${inputFilePath} cannot be opened`, { exitCode: EXIT_FAIL, cause: error });
    }
    const st = fstatSync(inputFd);
    if (!st.isFile()) {
      throw new CliError("settings.invalid", `--in ${inputFilePath} is not a regular file`, { exitCode: EXIT_FAIL });
    }

    // Pass 1: full stream integrity, ST16, anti-smuggling, and archive reference discovery BEFORE writing anything or locking the store.
    const verified = await preverifyStream(inputFd, archivesInDir !== null);

    // Ensure parent directory of a SQLite target store exists (0700 if created) and verify target path is not a symlink.
    let targetExists = false;
    if (!target.isPostgres) {
      const storeParent = dirname(target.store);
      mkdirSync(storeParent, { recursive: true, mode: 0o700 });
      try {
        const targetStat = lstatSync(target.store);
        if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
          throw new CliError("store.failed", `${storeLabel} is not a regular file`, { exitCode: EXIT_FAIL });
        }
        targetExists = true;
      } catch (error) {
        if ((error as { code?: unknown }).code !== "ENOENT") throw error;
      }
    }

    // Read-only pre-check when target store already exists (or is PostgreSQL) and `--archives` would copy files,
    // so a non-empty or too-new target fails closed without leaving copied archive files behind.
    if ((target.isPostgres || targetExists) && archivesInDir !== null && verified.archiveRefs.size > 0) {
      const probe = await openKernelForTarget(target);
      try {
        const isEmpty = await probe.reading(async tx => {
          const roots = await tx.children(null, { limit: 1 });
          if (roots.atoms.length > 0) return false;
          const ch = await tx.changes(0, 1);
          if (ch.changes.length > 0 || ch.last > 0) return false;
          if ((await tx.keyFingerprint()) !== null) return false;
          if ((await tx.seedRevision()) !== null) return false;
          return true;
        });
        if (!isEmpty) {
          throw new CliError("store.failed", "target store is not empty", { exitCode: EXIT_FAIL });
        }
      } finally {
        await probe.close();
      }
    }

    // CL7, CL8: copy verified archives into target AVIOOS_FILES *before* acquiring the store write lock.
    const copiedArchives: VerifiedArchive[] = [];
    if (archivesInDir !== null && verified.archiveRefs.size > 0) {
      if (target.filesDir === null) {
        throw new CliError("settings.invalid", "AVIOOS_FILES is required with --archives when targeting a PostgreSQL store", { exitCode: EXIT_FAIL });
      }
      let srcEndpoint: ArchiveEndpoint | null = null;
      let dstEndpoint: ArchiveEndpoint | null = null;
      try {
        srcEndpoint = openArchiveEndpoint(archivesInDir, opts.env, "read", "--archives directory");
        dstEndpoint = openArchiveEndpoint(target.filesDir, opts.env, "write", "target files directory");
        for (const ref of verified.archiveRefs.values()) {
          copiedArchives.push(await verifyAndCopyArchive(srcEndpoint, dstEndpoint, ref, limits));
        }
        if (dstEndpoint.kind === "dir") syncDirBestEffort(dstEndpoint.dir);
      } finally {
        srcEndpoint?.cleanup?.();
        dstEndpoint?.cleanup?.();
      }
    }

    // Pass 2: open target store and stream verified rows all-or-nothing in one write transaction,
    // re-hashing every line on the same fd and checking count + SHA-256 before commit (prevents in-place TOCTOU).
    const kernel = await openKernelForTarget(target);
    try {
      const pathById = new Map<Id, string>();
      let archivesFolder: { id: Id; path: string } | null = null;
      const nowIso = (opts.now ? opts.now() : new Date()).toISOString();
      const pass2Hasher = new Bun.CryptoHasher("sha256");
      let pass2Count = 0;
      let pass2LinkCount = 0;
      let pass2TrailerSeen = false;
      let firstLink: ExportLinkRow | null = null;
      const expectedShaBuf = Buffer.from(verified.sha256, "hex");
      const iter = readLinesFromFd(inputFd);

      async function* streamRows(): AsyncGenerator<ExportRow> {
        let headerSeen = false;
        for (;;) {
          const step = await iter.next();
          if (step.done) break;
          const { rawWithNl, text } = step.value;
          if (!headerSeen) {
            headerSeen = true;
            pass2Hasher.update(rawWithNl);
            continue;
          }
          let obj: unknown;
          try {
            obj = JSON.parse(text);
          } catch {
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          if (!isPlainObj(obj) || typeof obj.kind !== "string") {
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          if (obj.kind === "trailer") {
            pass2TrailerSeen = true;
            break;
          }
          if (obj.kind === "link") {
            pass2Hasher.update(rawWithNl);
            firstLink = parseAndValidateLinkLine(obj);
            pass2LinkCount++;
            break;
          }
          if (obj.kind !== "atom") {
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          pass2Hasher.update(rawWithNl);
          const parsed = parseAndValidateAtomLine(obj);
          const parentPath = parsed.parent_id === null ? null : pathById.get(parsed.parent_id);
          if (parsed.parent_id !== null && parentPath === undefined) {
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          const path = pathUnder(parentPath ?? null, parsed.id);
          pathById.set(parsed.id, path);
          if (parsed.urn === "archives") {
            archivesFolder = { id: parsed.id, path };
          }
          pass2Count++;
          yield {
            id: parsed.id,
            parent_id: parsed.parent_id,
            path,
            name: parsed.name,
            type: parsed.type,
            system: parsed.system,
            doc: parsed.docJson,
            config: parsed.configJson,
            urn: parsed.urn,
            revision: parsed.revision,
            created_at: parsed.created_at,
            updated_at: parsed.updated_at,
            created_by: parsed.created_by,
            updated_by: parsed.updated_by,
            created_via: parsed.created_via,
            updated_via: parsed.updated_via,
            text_by: parsed.text_by,
            text_via: parsed.text_via,
          };
        }
      }

      async function* streamLinks(): AsyncGenerator<ExportLinkRow> {
        if (firstLink !== null) {
          const pending = firstLink;
          firstLink = null;
          yield pending;
        }
        for (;;) {
          const step = await iter.next();
          if (step.done) break;
          const { rawWithNl, text } = step.value;
          if (pass2TrailerSeen) {
            if (text.trim() === "") continue;
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          let obj: unknown;
          try {
            obj = JSON.parse(text);
          } catch {
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          if (!isPlainObj(obj) || typeof obj.kind !== "string") {
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          if (obj.kind === "trailer") {
            pass2TrailerSeen = true;
            continue;
          }
          if (obj.kind !== "link") {
            throw new CliError("store.failed", "export stream modified during import", { exitCode: EXIT_FAIL });
          }
          pass2Hasher.update(rawWithNl);
          const link = parseAndValidateLinkLine(obj);
          pass2LinkCount++;
          yield link;
        }
      }

      let loaded: { atoms: number; links: number };
      try {
        loaded = await kernel.importSnapshot({
          seed_revision: verified.header.seed_revision,
          unindexed: verified.header.unindexed,
          rows: streamRows(),
          links: streamLinks(),
          onBeforeCommit: bulkInsert => {
            const pass2ShaBuf = Buffer.from(pass2Hasher.digest("hex"), "hex");
            if (
              !pass2TrailerSeen ||
              pass2Count !== verified.atomCount ||
              pass2LinkCount !== verified.linkCount ||
              pass2ShaBuf.length !== expectedShaBuf.length ||
              !timingSafeEqual(pass2ShaBuf, expectedShaBuf)
            ) {
              throw new CliError("store.failed", "export stream integrity check failed during import (modified between passes)", {
                exitCode: EXIT_FAIL,
              });
            }
            if (copiedArchives.length === 0) return;
            if (archivesFolder === null) {
              throw new CliError("store.failed", "imported store has no archives folder for --archives", { exitCode: EXIT_FAIL });
            }
            for (const arch of copiedArchives) {
              const id = newId();
              const doc = JSON.stringify({
                name: arch.digest,
                type: ARCHIVE_TYPE,
                size: arch.size,
                count: arch.count,
                waiting: 0,
                held: arch.held,
              });
              bulkInsert({
                id,
                parent_id: archivesFolder.id,
                path: pathUnder(archivesFolder.path, id),
                name: arch.digest,
                type: ARCHIVE_TYPE,
                system: 0,
                doc,
                config: null,
                urn: null,
                revision: 1,
                created_at: nowIso,
                updated_at: nowIso,
                created_by: null,
                updated_by: null,
              });
            }
          },
        });
      } finally {
        await iter.return?.(undefined);
      }

      return {
        atoms: loaded.atoms,
        links: loaded.links,
        archives: copiedArchives.length,
        sha256: verified.sha256,
        store: target.fromStoreFile ? "(from store-file)" : target.isPostgres ? "(postgresql)" : target.store,
      };
    } finally {
      await kernel.close();
    }
  } finally {
    if (inputFd !== null) {
      try {
        closeSync(inputFd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    cleanupSpool?.();
  }
}

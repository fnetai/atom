// Pure vector-scan interface with an optional #![no_std] Rust library loaded via `bun:ffi`
// and an identical pure TypeScript fallback.
//
// Conditions:
// 1. A load failure latches to TypeScript for the process. Non-shipping targets and unbuilt source
//    checkouts (`ENOENT`) fall back quietly; compiled shipping binaries missing their library, and
//    any present library that fails trust/SHA-256/`dlopen`/ABI checks, warn once. A per-call `-1`
//    return (bad caller lengths) logs once and falls back for that call only without latching.
// 2. Released/compiled binaries load ONLY from beside/inside the program (or the owner-only
//    `<dataDir>/native/<sha256>.so` cache for embedded Linux binaries) — never from CWD, PATH,
//    or an environment variable. From source, only `native/vec/dist/<target>/` is consulted.
// 3. Not wired into search yet.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { dlopen, type Library } from "bun:ffi";
import { dataDir, type EnvMap } from "../cli/paths";

/** Compile-time embedded Linux `#![no_std]` `.so` (injected only by release/CI Linux `bun build --compile`). */
declare const __AVIOOS_VEC_SO_B64__: string | undefined;

export const VEC_ABI_VERSION = 1;

export const VEC_BACKEND_TS = 0;
export const VEC_BACKEND_SCALAR = 1;
export const VEC_BACKEND_NEON = 2;
export const VEC_BACKEND_AVX2 = 3;

const NONE_ALLOW = new Uint8Array(8);
const MAX_U32 = 0xffff_ffff;
const MAX_I32 = 0x7fff_ffff;
const SHA256_SO_RE = /^[0-9a-f]{64}\.so$/;
const TMP_PRUNE_AGE_MS = 60_000;

const VEC_SYMBOLS = {
  vec_abi_version: { args: [], returns: "u32" },
  vec_backend: { args: [], returns: "u32" },
  vec_scan: {
    args: ["ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "ptr", "usize"],
    returns: "i32",
  },
  vec_scan_scalar: {
    args: ["ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "usize", "ptr", "ptr", "usize"],
    returns: "i32",
  },
} as const;

type VecLib = Library<typeof VEC_SYMBOLS>;

export type VecScanFn = (
  rows: Int8Array,
  query: Int8Array,
  scales: Float32Array,
  allow: Uint8Array,
  score: Float32Array,
  index: Uint32Array,
) => number;

export interface VecScannerOptions {
  /** Overrides compiled-binary detection (defaults to checking Bun's `/$bunfs/` virtual root). */
  isCompiled?: boolean;
  /** Path to the running executable (defaults to `process.execPath`). */
  execPath?: string;
  /** Repository root used only in source-checkout mode (`isCompiled === false`). */
  repoRoot?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Owner-only avioos data directory used when materializing embedded Linux bytes. */
  dataDirPath?: string;
  /** Optional environment map used to resolve the default `dataDir` in compiled Linux mode. */
  env?: EnvMap;
  /** Optional embedded library bytes for single-file Linux builds. */
  embeddedBytes?: Uint8Array | null;
  /** Single-line warning sink (defaults to `console.warn`). */
  warn?: (message: string) => void;
  /** Test-only override for the trusted file path (ignored when `isCompiled === true`). */
  testLibraryPath?: string;
}

export interface VecScanner {
  scan: VecScanFn;
  scanScalar: VecScanFn;
  /** Active backend ID after attempting load (`0` = TS fallback, `1` = scalar, `2` = NEON, `3` = AVX2). */
  backend: () => number;
  /** Resolved library path that was successfully loaded, or `null` when running pure TS. */
  loadedPath: () => string | null;
  /** Closes the underlying dynamic library handle if open. */
  close: () => void;
}

/**
 * Pure TypeScript exact scan matching `native/vec/scan.rs`:
 * - Validates lengths identically, returning `-1` without reading on invalid input.
 * - Uses `Math.fround(dot * scales[i])` with strict `>` so lower row index always wins ties.
 */
export function vecScanTs(
  rows: Int8Array,
  query: Int8Array,
  scales: Float32Array,
  allow: Uint8Array,
  score: Float32Array,
  index: Uint32Array,
): number {
  const dim = query.length;
  const n = scales.length;
  const k = score.length;
  if (dim === 0 || k === 0 || k !== index.length) return -1;
  if (n > MAX_U32 || k > MAX_I32) return -1;
  if (n * dim !== rows.length) return -1;
  const allowLen = allow.length;
  if (allowLen !== 0 && allowLen < Math.ceil(n / 8)) return -1;
  if (n === 0) return 0;

  let have = 0;
  for (let i = 0; i < n; i++) {
    if (allowLen !== 0 && (allow[i >>> 3]! & (1 << (i & 7))) === 0) continue;
    let dot = 0;
    const base = i * dim;
    for (let j = 0; j < dim; j++) {
      dot = (dot + rows[base + j]! * query[j]!) | 0;
    }
    const s = Math.fround(dot * scales[i]!);
    if (have === k && !(s > score[have - 1]!)) continue;
    let p = have < k ? have++ : k - 1;
    while (p > 0 && s > score[p - 1]!) {
      score[p] = score[p - 1]!;
      index[p] = index[p - 1]!;
      p--;
    }
    score[p] = s;
    index[p] = i;
  }
  return have;
}

function defaultRepoRoot(): string {
  return resolve(import.meta.dir, "..", "..");
}

function detectCompiled(): boolean {
  return import.meta.dir.startsWith("/$bunfs") || import.meta.url.includes("/$bunfs/");
}

function hostTargetLabel(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  return null;
}

function libFileName(platform: NodeJS.Platform): string | null {
  if (platform === "darwin") return "libavioos_vec.dylib";
  if (platform === "linux") return "libavioos_vec.so";
  return null;
}

function defaultEmbeddedBytes(): Uint8Array | null {
  if (typeof __AVIOOS_VEC_SO_B64__ === "string" && __AVIOOS_VEC_SO_B64__.length > 0) {
    return new Uint8Array(Buffer.from(__AVIOOS_VEC_SO_B64__, "base64"));
  }
  return null;
}

function isOwnedAndPrivateWritable(st: Stats, allowRoot: boolean): boolean {
  const uid = process.getuid?.();
  if (uid !== undefined) {
    const okOwner = st.uid === uid || (allowRoot && st.uid === 0);
    if (!okOwner) return false;
  }
  return (Number(st.mode) & 0o022) === 0;
}

/**
 * Verifies a library located beside/inside the installed program (e.g. `avioos.app/Contents/Frameworks`,
 * `/usr/local/lib/avioos`, Homebrew prefix, or source `native/vec/dist`).
 * Accepts group-writable directories (Homebrew `admin` `0775`, Debian `/usr/local/lib` `2775`) and
 * other owners (admin-dragged `.app`), while rejecting symlinks, non-directories, world-writable
 * directories/files, non-files, and empty files.
 */
function verifyProgramLibraryFile(filePath: string, checkDirs: readonly string[]): { ok: true } | { ok: false; reason: string } {
  for (const dir of checkDirs) {
    let st: Stats;
    try {
      st = lstatSync(dir);
    } catch {
      return { ok: false, reason: `missing directory ${dir}` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: `untrusted directory ${dir}` };
    }
    if ((Number(st.mode) & 0o002) !== 0) {
      return { ok: false, reason: `world-writable directory ${dir}` };
    }
  }
  let fileStat: Stats;
  try {
    fileStat = lstatSync(filePath);
  } catch {
    return { ok: false, reason: `missing library ${filePath}` };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0) {
    return { ok: false, reason: `untrusted library file ${filePath}` };
  }
  if ((Number(fileStat.mode) & 0o002) !== 0) {
    return { ok: false, reason: `world-writable library file ${filePath}` };
  }
  return { ok: true };
}

/**
 * Verifies a cached embedded library inside `<dataDir>/native/<sha256>.so`.
 * Keeps strict owner-only permissions (`0700`) and non-symlink checks on every component.
 */
function verifyCacheLibraryFile(filePath: string, dataDirPath: string, nativeDirPath: string): { ok: true } | { ok: false; reason: string } {
  let dataStat: Stats;
  try {
    dataStat = lstatSync(dataDirPath);
  } catch {
    return { ok: false, reason: `missing directory ${dataDirPath}` };
  }
  if (dataStat.isSymbolicLink() || !dataStat.isDirectory() || !isOwnedAndPrivateWritable(dataStat, true)) {
    return { ok: false, reason: `unsafe ownership or permissions on ${dataDirPath}` };
  }
  let nativeStat: Stats;
  try {
    nativeStat = lstatSync(nativeDirPath);
  } catch {
    return { ok: false, reason: `missing directory ${nativeDirPath}` };
  }
  const uid = process.getuid?.();
  if (
    nativeStat.isSymbolicLink() ||
    !nativeStat.isDirectory() ||
    (uid !== undefined && nativeStat.uid !== uid) ||
    (Number(nativeStat.mode) & 0o077) !== 0
  ) {
    return { ok: false, reason: `unsafe ownership or permissions on ${nativeDirPath}` };
  }
  let fileStat: Stats;
  try {
    fileStat = lstatSync(filePath);
  } catch {
    return { ok: false, reason: `missing library ${filePath}` };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0) {
    return { ok: false, reason: `untrusted library file ${filePath}` };
  }
  if ((uid !== undefined && fileStat.uid !== uid) || (Number(fileStat.mode) & 0o077) !== 0) {
    return { ok: false, reason: `unsafe ownership or permissions on ${filePath}` };
  }
  return { ok: true };
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Materializes embedded Linux `.so` bytes into `<dataDirPath>/native/<sha256>.so` (mode `0700` dir,
 * SHA-256 verified before load, older `<hash>.so` files pruned at startup). Never uses `/tmp`.
 */
export function materializeEmbeddedVecLib(dataDirPath: string, bytes: Uint8Array, precomputedHash?: string): string {
  const hash = precomputedHash ?? sha256Hex(bytes);
  if (!SHA256_HEX_RE.test(hash)) {
    throw new Error(`invalid sha256 hash: ${hash}`);
  }
  const resolvedDataDir = resolve(dataDirPath);
  const nativeDir = join(resolvedDataDir, "native");
  const targetName = `${hash}.so`;
  const targetPath = join(nativeDir, targetName);

  // Create `<dataDir>` with 0700 on first run if absent, then verify it is real, non-symlink, and safe.
  let dataStat: Stats | null = null;
  try {
    dataStat = lstatSync(resolvedDataDir);
  } catch (err) {
    if ((err as { code?: unknown }).code !== "ENOENT") throw err;
  }
  if (dataStat === null) {
    mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
    dataStat = lstatSync(resolvedDataDir);
  }
  if (dataStat.isSymbolicLink() || !dataStat.isDirectory() || !isOwnedAndPrivateWritable(dataStat, true)) {
    throw new Error(`unsafe ownership or permissions on data directory: ${resolvedDataDir}`);
  }

  let dirStat: ReturnType<typeof lstatSync> | null = null;
  try {
    dirStat = lstatSync(nativeDir);
  } catch {
    dirStat = null;
  }
  if (dirStat !== null && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
    throw new Error(`unsafe native cache directory: ${nativeDir}`);
  }
  if (dirStat === null) {
    mkdirSync(nativeDir, { recursive: true, mode: 0o700 });
  }
  const checkedDir = lstatSync(nativeDir);
  const uid = process.getuid?.();
  if (
    checkedDir.isSymbolicLink() ||
    !checkedDir.isDirectory() ||
    (uid !== undefined && checkedDir.uid !== uid) ||
    (checkedDir.mode & 0o077) !== 0
  ) {
    throw new Error(`unsafe ownership or permissions on native cache directory: ${nativeDir}`);
  }

  let validExisting = false;
  try {
    const existing = lstatSync(targetPath);
    if (
      !existing.isSymbolicLink() &&
      existing.isFile() &&
      existing.size === bytes.byteLength &&
      (uid === undefined || existing.uid === uid) &&
      (existing.mode & 0o077) === 0
    ) {
      validExisting = sha256Hex(readFileSync(targetPath)) === hash;
    }
  } catch {
    validExisting = false;
  }

  if (!validExisting) {
    const tmpPath = join(nativeDir, `${targetName}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      writeFileSync(tmpPath, bytes, { mode: 0o700, flag: "wx" });
      chmodSync(tmpPath, 0o700);
      renameSync(tmpPath, targetPath);
    } finally {
      rmSync(tmpPath, { force: true });
    }
  }

  // Prune older cached libraries left by previous versions; skip recent `.tmp` files to avoid
  // racing with a concurrent startup materializing the same cache directory.
  const nowMs = Date.now();
  for (const entry of readdirSync(nativeDir)) {
    if (entry === targetName) continue;
    const entryPath = join(nativeDir, entry);
    if (SHA256_SO_RE.test(entry)) {
      try {
        rmSync(entryPath, { force: true });
      } catch {
        // Best-effort cleanup.
      }
      continue;
    }
    if (entry.endsWith(".tmp")) {
      try {
        const st = lstatSync(entryPath);
        if (nowMs - st.mtimeMs > TMP_PRUNE_AGE_MS) {
          rmSync(entryPath, { force: true });
        }
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  return targetPath;
}

function entryPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

type Candidate =
  | { kind: "program"; path: string; checkDirs: string[] }
  | { kind: "cache"; path: string; dataDirPath: string; nativeDirPath: string; expectedSha256: string };

type ResolveResult =
  | { status: "found"; candidate: Candidate }
  | { status: "absent"; silent: boolean };

function resolveRealExecPath(execPath: string): string {
  try {
    return realpathSync(execPath);
  } catch {
    return resolve(execPath);
  }
}

function resolveCandidate(opts: VecScannerOptions): ResolveResult {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const isCompiled = opts.isCompiled ?? detectCompiled();
  const fileName = libFileName(platform);
  if (fileName === null) return { status: "absent", silent: true };

  if (!isCompiled && opts.testLibraryPath !== undefined) {
    const abs = resolve(opts.testLibraryPath);
    return { status: "found", candidate: { kind: "program", path: abs, checkDirs: [dirname(abs)] } };
  }

  const target = hostTargetLabel(platform, arch);
  if (target === null) return { status: "absent", silent: true };

  if (isCompiled) {
    const execDir = dirname(resolveRealExecPath(opts.execPath ?? process.execPath));
    if (platform === "darwin") {
      // Signed sibling inside `avioos.app/Contents/Frameworks/libavioos_vec.dylib`.
      const contentsDir = resolve(execDir, "..");
      const appDir = resolve(contentsDir, "..");
      const frameworksDir = join(contentsDir, "Frameworks");
      return {
        status: "found",
        candidate: { kind: "program", path: join(frameworksDir, fileName), checkDirs: [appDir, contentsDir, frameworksDir] },
      };
    }
    if (platform === "linux") {
      const libParentDir = resolve(execDir, "..", "lib");
      const siblingLibDir = join(libParentDir, "avioos");
      const siblingLib = join(siblingLibDir, fileName);
      if (entryPresent(siblingLib)) {
        return {
          status: "found",
          candidate: { kind: "program", path: siblingLib, checkDirs: [libParentDir, siblingLibDir] },
        };
      }
      const sameDir = join(execDir, fileName);
      if (entryPresent(sameDir)) {
        return {
          status: "found",
          candidate: { kind: "program", path: sameDir, checkDirs: [execDir] },
        };
      }
      const embedded = opts.embeddedBytes !== undefined ? opts.embeddedBytes : defaultEmbeddedBytes();
      const targetDataDir = opts.dataDirPath ?? dataDir(opts.env ?? process.env, platform);
      if (embedded && embedded.byteLength > 0 && targetDataDir) {
        const expected = sha256Hex(embedded);
        const materialized = materializeEmbeddedVecLib(targetDataDir, embedded, expected);
        return {
          status: "found",
          candidate: {
            kind: "cache",
            path: materialized,
            dataDirPath: resolve(targetDataDir),
            nativeDirPath: dirname(materialized),
            expectedSha256: expected,
          },
        };
      }
    }
    return { status: "absent", silent: false };
  }

  // Source checkout mode: strictly `<repoRoot>/native/vec/dist/<target>/<fileName>`.
  // Quiet when not built locally (ENOENT); warns only if present and invalid/untrusted.
  const repoRoot = resolve(opts.repoRoot ?? defaultRepoRoot());
  const targetDir = join(repoRoot, "native", "vec", "dist", target);
  const srcPath = join(targetDir, fileName);
  if (!entryPresent(srcPath)) return { status: "absent", silent: true };
  return { status: "found", candidate: { kind: "program", path: srcPath, checkDirs: [targetDir] } };
}

export function createVecScanner(options: VecScannerOptions = {}): VecScanner {
  const warn = options.warn ?? ((msg: string) => console.warn(msg));
  let warnedLoad = false;
  let warnedBadCall = false;
  let attempted = false;
  let latchedFallback = false;
  let lib: VecLib | null = null;
  let libPath: string | null = null;
  let activeBackend = VEC_BACKEND_TS;

  const warnLoadOnce = (reason: string) => {
    if (warnedLoad) return;
    warnedLoad = true;
    warn(`[vec] native vector-scan unavailable (${reason}); using TypeScript fallback`);
  };

  const warnBadCallOnce = () => {
    if (warnedBadCall) return;
    warnedBadCall = true;
    warn(`[vec] native vector-scan refused invalid call arguments (-1); using TypeScript fallback for this call`);
  };

  const ensureLoaded = (): VecLib | null => {
    if (latchedFallback) return null;
    if (attempted) return lib;
    attempted = true;

    let resolved: ResolveResult;
    try {
      resolved = resolveCandidate(options);
    } catch (err) {
      latchedFallback = true;
      warnLoadOnce(err instanceof Error ? err.message : String(err));
      return null;
    }
    if (resolved.status === "absent") {
      latchedFallback = true;
      if (!resolved.silent) warnLoadOnce("no native library found");
      return null;
    }
    const candidate = resolved.candidate;

    const trust =
      candidate.kind === "cache"
        ? verifyCacheLibraryFile(candidate.path, candidate.dataDirPath, candidate.nativeDirPath)
        : verifyProgramLibraryFile(candidate.path, candidate.checkDirs);
    if (!trust.ok) {
      latchedFallback = true;
      warnLoadOnce(trust.reason);
      return null;
    }

    if (candidate.kind === "cache") {
      try {
        const actual = sha256Hex(readFileSync(candidate.path));
        if (actual !== candidate.expectedSha256) {
          latchedFallback = true;
          warnLoadOnce("sha256 mismatch on cached library");
          return null;
        }
      } catch (err) {
        latchedFallback = true;
        warnLoadOnce(err instanceof Error ? err.message : String(err));
        return null;
      }
    }

    let opened: VecLib;
    try {
      opened = dlopen(candidate.path, VEC_SYMBOLS);
    } catch (err) {
      latchedFallback = true;
      warnLoadOnce(err instanceof Error ? err.message : String(err));
      return null;
    }

    try {
      const abi = opened.symbols.vec_abi_version();
      if (abi !== VEC_ABI_VERSION) {
        opened.close();
        latchedFallback = true;
        warnLoadOnce(`ABI mismatch (got ${abi}, expected ${VEC_ABI_VERSION})`);
        return null;
      }
      activeBackend = opened.symbols.vec_backend();
      lib = opened;
      libPath = candidate.path;
      return lib;
    } catch (err) {
      try {
        opened.close();
      } catch {
        // Ignore close errors during fallback.
      }
      latchedFallback = true;
      warnLoadOnce(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const invoke = (
    useScalar: boolean,
    rows: Int8Array,
    query: Int8Array,
    scales: Float32Array,
    allow: Uint8Array,
    score: Float32Array,
    index: Uint32Array,
  ): number => {
    const loaded = ensureLoaded();
    if (loaded === null || score.length !== index.length) {
      if (loaded !== null && score.length !== index.length) warnBadCallOnce();
      return vecScanTs(rows, query, scales, allow, score, index);
    }
    const allowPtr = allow.length === 0 ? NONE_ALLOW : allow;
    const rc = useScalar
      ? loaded.symbols.vec_scan_scalar(
          rows,
          rows.length,
          query,
          query.length,
          scales,
          scales.length,
          allowPtr,
          allow.length,
          score,
          index,
          score.length,
        )
      : loaded.symbols.vec_scan(
          rows,
          rows.length,
          query,
          query.length,
          scales,
          scales.length,
          allowPtr,
          allow.length,
          score,
          index,
          score.length,
        );
    if (rc < 0) {
      // Condition 1: caller fault; fall back for this call only without latching native off.
      warnBadCallOnce();
      return vecScanTs(rows, query, scales, allow, score, index);
    }
    return rc;
  };

  return {
    scan: (rows, query, scales, allow, score, index) => invoke(false, rows, query, scales, allow, score, index),
    scanScalar: (rows, query, scales, allow, score, index) => invoke(true, rows, query, scales, allow, score, index),
    backend: () => {
      ensureLoaded();
      return activeBackend;
    },
    loadedPath: () => {
      ensureLoaded();
      return libPath;
    },
    close: () => {
      if (lib !== null) {
        try {
          lib.close();
        } catch {
          // Ignore close errors.
        }
        lib = null;
        libPath = null;
        activeBackend = VEC_BACKEND_TS;
      }
    },
  };
}

/** Quietly probes whether the native vector-scan library loads on this host/install. */
export function probeVecScanBackend(options: VecScannerOptions = {}): "native" | "TypeScript" {
  const scanner = createVecScanner({ ...options, warn: () => {} });
  try {
    return scanner.backend() === VEC_BACKEND_TS ? "TypeScript" : "native";
  } finally {
    scanner.close();
  }
}

let defaultScanner: VecScanner | null = null;

/** Default singleton vector scanner using pure TS fallback when no trusted native library is present. */
export function vecScan(
  rows: Int8Array,
  query: Int8Array,
  scales: Float32Array,
  allow: Uint8Array,
  score: Float32Array,
  index: Uint32Array,
): number {
  defaultScanner ??= createVecScanner();
  return defaultScanner.scan(rows, query, scales, allow, score, index);
}

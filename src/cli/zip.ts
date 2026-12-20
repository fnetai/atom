// DI6, DI7, DI15: strict in-process ZIP validator and extractor for macOS `avioos.app` bundles.
// - Never shells out to unzip/ditto on untrusted archives inside `avioos update`.
// - Validates EOCD -> Central Directory -> matching Local File Header, entry count <= 64,
//   strict `avioos.app/...` allowlist, exact & case-insensitive (APFS) duplicate rejection,
//   Unix `S_IFMT` (regular files & dirs only; zero symlinks/FIFOs/devices/sockets),
//   zero setuid/setgid/sticky (`0o7000`), CRC-32 verification, bounded inflation
//   (`maxOutputLength: remaining`), and exact total `unpacked_size` matching `release.json`.

import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { CliError, EXIT_FAIL } from "./errors";

/** DI15: maximum number of entries permitted in a macOS `avioos.app` release `.zip`. */
export const MAX_BUNDLE_ZIP_ENTRIES = 64;
/** Maximum uncompressed bundle bytes accepted (512 MiB, matching DI7 `MAX_ARTIFACT_UNPACKED_BYTES`). */
export const MAX_BUNDLE_UNPACKED_BYTES = 512 * 1024 * 1024;

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LFH = 0x04034b50;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

export interface ParsedZipEntry {
  /** Normalized relative path (`avioos.app` or `avioos.app/...`, no trailing slash). */
  path: string;
  isDir: boolean;
  /** Sanitized file/dir mode (`0o755` or `0o644`). */
  mode: number;
  /** Decompressed bytes for regular files (empty for directories). */
  data: Uint8Array;
}

export interface ParsedBundleZip {
  entries: ParsedZipEntry[];
  /** Exact sum of uncompressed regular-file payload bytes across all entries (0 for dirs). */
  unpackedSize: number;
}

function zipDigestError(msg: string, cause?: unknown): CliError {
  return new CliError("release.digest", msg, { exitCode: EXIT_FAIL, ...(cause !== undefined ? { cause } : {}) });
}

/** Finds the End of Central Directory record scanning backward from the end of `bytes`. */
function findEocdOffset(view: DataView, byteLength: number): number {
  const minOff = Math.max(0, byteLength - 22 - 65535);
  for (let off = byteLength - 22; off >= minOff; off--) {
    if (view.getUint32(off, true) === SIG_EOCD) {
      const commentLen = view.getUint16(off + 20, true);
      if (off + 22 + commentLen === byteLength) return off;
    }
  }
  throw zipDigestError("invalid zip archive: end of central directory not found");
}

/**
 * Validates and normalizes an archive entry name:
 * - Strictly under `avioos.app` (`avioos.app` or `avioos.app/...`)
 * - Rejects NUL, ASCII control chars, backslashes, leading `/`, `.` / `..`, empty segments
 */
function normalizeBundleEntryPath(rawName: string): { path: string; isDir: boolean } {
  if (rawName === "" || rawName.length > 512) {
    throw zipDigestError("invalid zip entry path length");
  }
  if (/[\u0000-\u001F\u007F\\]/.test(rawName)) {
    throw zipDigestError("zip entry path contains control characters or backslashes");
  }
  if (rawName.startsWith("/")) {
    throw zipDigestError(`zip entry path must be relative: ${rawName}`);
  }
  const isDir = rawName.endsWith("/");
  const trimmed = isDir ? rawName.slice(0, -1) : rawName;
  if (trimmed === "" || trimmed.endsWith("/")) {
    throw zipDigestError(`malformed zip entry path: ${rawName}`);
  }
  const parts = trimmed.split("/");
  if (parts[0] !== "avioos.app") {
    throw zipDigestError(`zip entry outside avioos.app/: ${rawName}`);
  }
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw zipDigestError(`unsafe zip entry path segment: ${rawName}`);
    }
  }
  return { path: trimmed, isDir };
}

/** Validates Unix `S_IFMT` and mode bits, returning sanitized mode (`0o755` or `0o644`). */
function sanitizeZipEntryMode(path: string, isDir: boolean, versionMadeBy: number, externalAttr: number): number {
  const hostOs = versionMadeBy >>> 8;
  const unixMode = (externalAttr >>> 16) & 0xffff;
  const ifmt = unixMode & S_IFMT;

  if (hostOs === 3 || hostOs === 19 || unixMode !== 0) {
    if ((unixMode & 0o7000) !== 0) {
      throw zipDigestError(`zip entry carries forbidden setuid/setgid/sticky bits: ${path}`);
    }
    if (isDir) {
      if (ifmt !== 0 && ifmt !== S_IFDIR) {
        throw zipDigestError(`zip directory entry has non-directory file type: ${path}`);
      }
      return 0o755;
    }
    if (ifmt !== 0 && ifmt !== S_IFREG) {
      throw zipDigestError(`zip entry is not a regular file (e.g. symlink/device/FIFO): ${path}`);
    }
    if (
      path === "avioos.app/Contents/MacOS/avioos" ||
      path === "avioos.app/Contents/Helpers/avioos-notify.app/Contents/MacOS/avioos-notify" ||
      (unixMode & 0o100) !== 0
    ) {
      return 0o755;
    }
    return 0o644;
  }

  if (isDir) return 0o755;
  return path === "avioos.app/Contents/MacOS/avioos" ||
    path === "avioos.app/Contents/Helpers/avioos-notify.app/Contents/MacOS/avioos-notify"
    ? 0o755
    : 0o644;
}

/**
 * DI6, DI7, DI15: parses, validates, and decompresses a macOS `avioos.app` `.zip` entirely in memory
 * under strict structural, APFS case-collision, Unix file-type, CRC-32, and bounded byte-count checks.
 */
export function parseAndVerifyMacBundleZip(
  zipBytes: Uint8Array,
  options: { expectedUnpackedSize?: number; maxUnpackedBytes?: number } = {},
): ParsedBundleZip {
  const maxBytes = Math.min(
    options.expectedUnpackedSize ?? MAX_BUNDLE_UNPACKED_BYTES,
    options.maxUnpackedBytes ?? MAX_BUNDLE_UNPACKED_BYTES,
  );
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_BUNDLE_UNPACKED_BYTES) {
    throw zipDigestError(`invalid expected unpacked size: ${maxBytes}`);
  }
  if (zipBytes.byteLength < 22) {
    throw zipDigestError("zip archive is truncated");
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOff = findEocdOffset(view, zipBytes.byteLength);

  const diskNum = view.getUint16(eocdOff + 4, true);
  const cdStartDisk = view.getUint16(eocdOff + 6, true);
  const entriesOnDisk = view.getUint16(eocdOff + 8, true);
  const totalEntries = view.getUint16(eocdOff + 10, true);
  const cdSize = view.getUint32(eocdOff + 12, true);
  const cdOffset = view.getUint32(eocdOff + 16, true);

  if (diskNum !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw zipDigestError("multi-disk zip archives are not supported");
  }
  if (totalEntries === 0 || totalEntries > MAX_BUNDLE_ZIP_ENTRIES) {
    throw zipDigestError(`zip archive entry count ${totalEntries} exceeds limit (${MAX_BUNDLE_ZIP_ENTRIES})`);
  }
  if (cdOffset + cdSize > eocdOff) {
    throw zipDigestError("zip central directory bounds are invalid");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const seenLower = new Map<string, string>();
  const entries: ParsedZipEntry[] = [];
  let unpackedSize = 0;
  let hasMainBinary = false;
  let hasInfoPlist = false;

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdEnd) {
      throw zipDigestError("truncated zip central directory header");
    }
    if (view.getUint32(cursor, true) !== SIG_CD) {
      throw zipDigestError("invalid zip central directory signature");
    }

    const versionMadeBy = view.getUint16(cursor + 4, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc32 = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttr = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) {
      throw zipDigestError("zip central directory entry overflows directory bounds");
    }

    if ((flags & 0x0001) !== 0) {
      throw zipDigestError("encrypted zip entries are not allowed");
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw zipDigestError(`unsupported zip compression method: ${method}`);
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw zipDigestError("zip64 entries are not supported");
    }

    const nameBytes = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen);
    let rawName: string;
    try {
      rawName = decoder.decode(nameBytes);
    } catch (error) {
      throw zipDigestError("zip entry filename is not valid UTF-8", error);
    }

    const { path, isDir } = normalizeBundleEntryPath(rawName);
    const lower = path.toLowerCase();
    const prior = seenLower.get(lower);
    if (prior !== undefined) {
      throw zipDigestError(`duplicate or case-colliding zip entry: ${path} vs ${prior}`);
    }
    seenLower.set(lower, path);

    const mode = sanitizeZipEntryMode(path, isDir, versionMadeBy, externalAttr);

    // Cross-check Local File Header against Central Directory (blocks parser differentials).
    if (localHeaderOffset + 30 > cdOffset) {
      throw zipDigestError(`invalid local file header offset for ${path}`);
    }
    if (view.getUint32(localHeaderOffset, true) !== SIG_LFH) {
      throw zipDigestError(`invalid local file header signature for ${path}`);
    }
    const lfhFlags = view.getUint16(localHeaderOffset + 6, true);
    const lfhMethod = view.getUint16(localHeaderOffset + 8, true);
    const lfhCrc = view.getUint32(localHeaderOffset + 14, true);
    const lfhCompSize = view.getUint32(localHeaderOffset + 18, true);
    const lfhUncompSize = view.getUint32(localHeaderOffset + 22, true);
    const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);

    if ((lfhFlags & 0x0001) !== 0 || lfhMethod !== method || lfhNameLen !== nameLen) {
      throw zipDigestError(`local file header mismatch for ${path}`);
    }
    const lfhNameBytes = zipBytes.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lfhNameLen);
    if (!Buffer.from(lfhNameBytes).equals(Buffer.from(nameBytes))) {
      throw zipDigestError(`local file header filename mismatch for ${path}`);
    }
    if ((lfhFlags & 0x0008) === 0) {
      if (lfhCrc !== crc32 || lfhCompSize !== compressedSize || lfhUncompSize !== uncompressedSize) {
        throw zipDigestError(`local file header sizes/CRC mismatch for ${path}`);
      }
    }

    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw zipDigestError(`zip entry payload overflows archive bounds: ${path}`);
    }

    if (isDir) {
      if (compressedSize !== 0 || uncompressedSize !== 0) {
        throw zipDigestError(`zip directory entry carries unexpected payload: ${path}`);
      }
      entries.push({ path, isDir: true, mode, data: new Uint8Array(0) });
    } else {
      const remaining = maxBytes - unpackedSize;
      if (uncompressedSize > remaining) {
        throw zipDigestError(`zip entry ${path} exceeds remaining unpacked byte budget (${remaining})`);
      }

      const compSlice = zipBytes.subarray(dataStart, dataEnd);
      let payload: Uint8Array;
      if (method === METHOD_STORE) {
        if (compressedSize !== uncompressedSize) {
          throw zipDigestError(`STORE zip entry size mismatch for ${path}`);
        }
        payload = new Uint8Array(compSlice);
      } else {
        try {
          const inflated = inflateRawSync(compSlice, { maxOutputLength: Math.max(1, remaining) });
          payload = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
        } catch (error) {
          throw zipDigestError(`failed to inflate zip entry ${path} within ${remaining} bytes`, error);
        }
      }

      if (payload.byteLength !== uncompressedSize) {
        throw zipDigestError(`decompressed size mismatch for ${path}: expected ${uncompressedSize}, got ${payload.byteLength}`);
      }
      const actualCrc = Number(Bun.hash.crc32(payload)) >>> 0;
      if (actualCrc !== crc32) {
        throw zipDigestError(`CRC-32 mismatch for ${path}: expected ${crc32.toString(16)}, got ${actualCrc.toString(16)}`);
      }

      unpackedSize += payload.byteLength;
      if (unpackedSize > maxBytes) {
        throw zipDigestError(`zip unpacked size ${unpackedSize} exceeds bound ${maxBytes}`);
      }
      if (path === "avioos.app/Contents/MacOS/avioos") hasMainBinary = true;
      if (path === "avioos.app/Contents/Info.plist") hasInfoPlist = true;
      entries.push({ path, isDir: false, mode, data: payload });
    }

    cursor = headerEnd;
  }

  if (cursor !== cdEnd) {
    throw zipDigestError("trailing bytes in zip central directory");
  }
  if (!hasMainBinary || !hasInfoPlist) {
    throw zipDigestError("macOS bundle zip is missing avioos.app/Contents/MacOS/avioos or Info.plist");
  }
  if (options.expectedUnpackedSize !== undefined && unpackedSize !== options.expectedUnpackedSize) {
    throw zipDigestError(
      `unpacked bundle size mismatch: expected ${options.expectedUnpackedSize} bytes, got ${unpackedSize}`,
    );
  }

  return { entries, unpackedSize };
}

/** DI6, DI14: computes the canonical `unpacked_size` of a macOS bundle `.zip` (exact sum of regular file bytes). */
export function measureZipUnpackedSize(zipBytes: Uint8Array): number {
  return parseAndVerifyMacBundleZip(zipBytes).unpackedSize;
}

/**
 * DI7, DI15: safely extracts a verified macOS `avioos.app` `.zip` into an existing empty `0700`
 * `stageDir`, creating `stageDir/avioos.app` (`0755`) exclusively (`O_CREAT|O_EXCL`) with fsynced files.
 * Returns the absolute path to `stageDir/avioos.app`.
 */
export function extractMacBundleZip(zipBytes: Uint8Array, stageDir: string, expectedUnpackedSize: number): string {
  const absStage = resolve(stageDir);
  const stageStat = lstatSync(absStage);
  if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
    throw zipDigestError(`staging directory ${absStage} is not a real directory`);
  }

  const parsed = parseAndVerifyMacBundleZip(zipBytes, { expectedUnpackedSize });
  const appRoot = join(absStage, "avioos.app");
  mkdirSync(appRoot, { recursive: true, mode: 0o755 });
  chmodSync(appRoot, 0o755);

  for (const entry of parsed.entries) {
    const target = resolve(absStage, entry.path);
    if (target !== appRoot && !target.startsWith(`${appRoot}/`)) {
      throw zipDigestError(`resolved extraction path escapes staging bundle: ${entry.path}`);
    }
    if (entry.isDir) {
      mkdirSync(target, { recursive: true, mode: 0o755 });
      chmodSync(target, 0o755);
      continue;
    }
    const parent = dirname(target);
    mkdirSync(parent, { recursive: true, mode: 0o755 });
    let fd: number | null = null;
    try {
      fd = openSync(target, "wx", entry.mode);
      let written = 0;
      while (written < entry.data.byteLength) {
        written += writeSync(fd, entry.data, written, entry.data.byteLength - written);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      chmodSync(target, entry.mode);
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failure.
        }
      }
    }
  }

  return appRoot;
}

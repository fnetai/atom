// Test-only pure-TS ZIP builder for DI6/DI7/DI15 tests (both valid macOS `avioos.app` bundles
// and crafted hostile ZIPs: Zip Slip, symlinks, suid bits, APFS case collisions, LFH mismatches, bombs).

import { deflateRawSync } from "node:zlib";

export interface TestZipEntryInput {
  name: string;
  data?: Uint8Array | string;
  /** Compression method (0 = STORE, 8 = DEFLATE; default 8 for files, 0 for dirs). */
  method?: number;
  /** Unix mode bits placed in external attributes high 16 bits (e.g. 0o100755, 0o120777, 0o040755). */
  unixMode?: number;
  /** General purpose bit flags (e.g. 0x0001 for encrypted). */
  flags?: number;
  /** Override Local File Header name (to test LFH vs CD mismatch). */
  lfhName?: string;
  /** Override CRC-32 in headers (to test corruption). */
  crcOverride?: number;
  /** Override uncompressed size in headers (to test header lie / zip bomb). */
  uncompressedSizeOverride?: number;
  /** Version made by (default (3 << 8) | 20 = Unix). */
  versionMadeBy?: number;
}

/** Builds a valid (or intentionally malformed) ZIP buffer in memory on macOS and Linux. */
export function buildTestZip(entries: readonly TestZipEntryInput[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const isDir = e.name.endsWith("/");
    const raw =
      e.data === undefined
        ? new Uint8Array(0)
        : typeof e.data === "string"
          ? new TextEncoder().encode(e.data)
          : e.data;
    const method = e.method ?? (isDir ? 0 : 8);
    const comp = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const crc = e.crcOverride ?? (Number(Bun.hash.crc32(raw)) >>> 0);
    const uncompSize = e.uncompressedSizeOverride ?? raw.byteLength;
    const flags = e.flags ?? 0;
    const versionMadeBy = e.versionMadeBy ?? ((3 << 8) | 20);
    const unixMode = e.unixMode ?? (isDir ? 0o040755 : 0o100644);
    const externalAttr = (unixMode << 16) >>> 0;

    const cdNameBytes = new TextEncoder().encode(e.name);
    const lfhNameBytes = new TextEncoder().encode(e.lfhName ?? e.name);

    const lfh = new Uint8Array(30 + lfhNameBytes.byteLength);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(6, flags, true);
    lfhView.setUint16(8, method, true);
    lfhView.setUint32(14, crc, true);
    lfhView.setUint32(18, comp.byteLength, true);
    lfhView.setUint32(22, uncompSize, true);
    lfhView.setUint16(26, lfhNameBytes.byteLength, true);
    lfhView.setUint16(28, 0, true);
    lfh.set(lfhNameBytes, 30);

    const cd = new Uint8Array(46 + cdNameBytes.byteLength);
    const cdView = new DataView(cd.buffer);
    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, versionMadeBy, true);
    cdView.setUint16(6, 20, true);
    cdView.setUint16(8, flags, true);
    cdView.setUint16(10, method, true);
    cdView.setUint32(16, crc, true);
    cdView.setUint32(20, comp.byteLength, true);
    cdView.setUint32(24, uncompSize, true);
    cdView.setUint16(28, cdNameBytes.byteLength, true);
    cdView.setUint16(30, 0, true);
    cdView.setUint16(32, 0, true);
    cdView.setUint16(34, 0, true);
    cdView.setUint16(36, 0, true);
    cdView.setUint32(38, externalAttr, true);
    cdView.setUint32(42, offset, true);
    cd.set(cdNameBytes, 46);

    localParts.push(lfh, comp);
    cdParts.push(cd);
    offset += lfh.byteLength + comp.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);

  const total = cdOffset + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

/** Builds a valid minimal macOS `avioos.app` release `.zip` carrying `binaryBytes` and `version` (using a test-only bundle ID by default so macOS LaunchServices is never polluted, #188/#221). */
export function buildTestMacBundleZip(
  binaryBytes: Uint8Array | string,
  version = "2.0.0",
  bundleId = "com.avioos.test.zip",
): Uint8Array {
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundleShortVersionString</key><string>${version.split("-")[0]}</string>
  <key>CFBundleVersion</key><string>${version.split("-")[0]}</string>
</dict></plist>\n`;
  return buildTestZip([
    { name: "avioos.app/", unixMode: 0o040755 },
    { name: "avioos.app/Contents/", unixMode: 0o040755 },
    { name: "avioos.app/Contents/Info.plist", data: plist, unixMode: 0o100644 },
    { name: "avioos.app/Contents/MacOS/", unixMode: 0o040755 },
    { name: "avioos.app/Contents/MacOS/avioos", data: binaryBytes, unixMode: 0o100755 },
    { name: "avioos.app/Contents/Resources/", unixMode: 0o040755 },
    { name: "avioos.app/Contents/Resources/avioos.icns", data: "icns-placeholder", unixMode: 0o100644 },
  ]);
}

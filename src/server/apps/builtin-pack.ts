// FL13, G18: byte-deterministic `.tgz` packer for built-in `@avioos` apps.
// Sorted paths (byte order), mtime = 0, uid = 0, gid = 0, strict `ustar\0` + `00` headers,
// and normalized gzip header (MTIME = 0, OS byte 9 = 0x03) so `archive.digest` is identical
// across macOS, Linux, Docker rebuilds (DI12), snapshots (ST8), and mixed-OS clusters.

import { TarReader } from "../registry/files/tar";

const BLOCK = 512;
const encoder = new TextEncoder();

export interface PackFile {
  path: string;
  content: Uint8Array;
}

export interface PackedArchive {
  bytes: Uint8Array;
  digest: string;
  size: number;
  count: number;
}

function splitUstarPath(path: string): { name: string; prefix: string } {
  const bytes = encoder.encode(path);
  if (bytes.length <= 100) return { name: path, prefix: "" };
  // Split at a `/` boundary so prefix <= 155 bytes and name <= 100 bytes.
  let splitAt = -1;
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== "/") continue;
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100) {
      splitAt = i;
      break;
    }
  }
  if (splitAt === -1) throw new Error(`builtin-pack: path too long for ustar header: ${path}`);
  return { prefix: path.slice(0, splitAt), name: path.slice(splitAt + 1) };
}

function ustarHeader(path: string, size: number): Uint8Array {
  const { name, prefix } = splitUstarPath(path);
  const block = new Uint8Array(BLOCK);
  const put = (text: string, at: number, max: number) => {
    const encoded = encoder.encode(text);
    if (encoded.length > max) throw new Error(`builtin-pack: field overflow at ${at}`);
    block.set(encoded, at);
  };
  put(name, 0, 100);
  put("0000644\0", 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124, 12);
  put("00000000000\0", 136, 12);
  put("        ", 148, 8);
  put("0", 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  if (prefix.length > 0) put(prefix, 345, 155);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += block[i]!;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return block;
}

/**
 * Packs `files` into a byte-deterministic gzip-compressed strict ustar archive and verifies it
 * through `TarReader` (`G18`) so any packed built-in archive is guaranteed valid.
 */
export function packDeterministicTgz(files: readonly PackFile[]): PackedArchive {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parts: Uint8Array[] = [];
  for (const file of sorted) {
    const header = ustarHeader(file.path, file.content.byteLength);
    parts.push(header, file.content);
    const pad = (BLOCK - (file.content.byteLength % BLOCK)) % BLOCK;
    if (pad > 0) parts.push(new Uint8Array(pad));
  }
  parts.push(new Uint8Array(2 * BLOCK));

  const totalLen = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const tarBytes = new Uint8Array(totalLen);
  let offset = 0;
  for (const part of parts) {
    tarBytes.set(part, offset);
    offset += part.byteLength;
  }

  // Self-verify strict G18 compliance against Atom's own TarReader.
  const reader = new TarReader(totalLen + 1024);
  reader.push(tarBytes);
  const read = reader.end();

  const gz = new Uint8Array(Bun.gzipSync(tarBytes, { level: 9 }));
  if (gz.byteLength < 10 || gz[0] !== 0x1f || gz[1] !== 0x8b || gz[3] !== 0) {
    throw new Error("builtin-pack: unexpected gzip header");
  }
  // FL13: normalize gzip MTIME (bytes 4..7 = 0) and OS byte (byte 9 = 0x03 Unix, overriding macOS 19 vs Linux 3).
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 0x03;

  const digest = `sha256-${new Bun.CryptoHasher("sha256").update(gz).digest("hex")}`;
  return { bytes: gz, digest, size: gz.byteLength, count: read.count };
}

/** FL13, FL14: committed pin entry for one `name@version` in `src/server/fixtures/builtin-apps.json`. */
export interface BuiltinPinEntry {
  readonly archive: string;
  readonly manifest: string;
}

/**
 * FL13, FL14: deterministic SHA-256 over the full built-in app manifest surface
 * (`archive` digest + `entry`, `icon`, `opens`, `asks`, `defaults`), so editing either
 * bundle/icon bytes OR any `apps/<name>/app.json` declaration without bumping `version`
 * changes the pin and fails at build time.
 */
export function builtinPinDigest(spec: {
  digest: string;
  entry: string;
  icon: string;
  opens: readonly string[];
  asks: readonly string[];
  defaults: readonly string[];
}): string {
  const canonical = JSON.stringify({
    archive: spec.digest,
    entry: spec.entry,
    icon: spec.icon,
    opens: [...spec.opens],
    asks: [...spec.asks],
    defaults: [...spec.defaults],
  });
  return `sha256-${new Bun.CryptoHasher("sha256").update(canonical).digest("hex")}`;
}

/**
 * FL13, FL14: verifies compiled built-in specs against `src/server/fixtures/builtin-apps.json`,
 * throwing an actionable error telling the author to raise `version` in `apps/<name>/app.json`.
 */
export function checkBuiltinPins(
  specs: readonly {
    name: string;
    version: string;
    digest: string;
    entry: string;
    icon: string;
    opens: readonly string[];
    asks: readonly string[];
    defaults: readonly string[];
  }[],
  pins: Record<string, BuiltinPinEntry | string>,
): void {
  if (typeof pins !== "object" || pins === null || Array.isArray(pins)) {
    throw new Error(`Built-in app pins in src/server/fixtures/builtin-apps.json must be a JSON object.`);
  }
  for (const spec of specs) {
    const key = `${spec.name}@${spec.version}`;
    const pinned = Object.hasOwn(pins, key) ? pins[key] : undefined;
    const actualManifest = builtinPinDigest(spec);
    if (pinned === undefined) {
      throw new Error(
        `Built-in app ${key} is missing from src/server/fixtures/builtin-apps.json; run "bun scripts/update-builtin-pins.ts" to record the new version.`,
      );
    }
    if (typeof pinned === "string") {
      throw new Error(
        `Built-in app ${key} pin in src/server/fixtures/builtin-apps.json must be { archive, manifest }; run "bun scripts/update-builtin-pins.ts".`,
      );
    }
    if (pinned.archive !== spec.digest) {
      throw new Error(
        `Built-in app ${key} archive digest changed (${pinned.archive} -> ${spec.digest}): raise version in apps/${spec.name}/app.json and run "bun scripts/update-builtin-pins.ts".`,
      );
    }
    if (pinned.manifest !== actualManifest) {
      throw new Error(
        `Built-in app ${key} manifest changed (${pinned.manifest} -> ${actualManifest}): raise version in apps/${spec.name}/app.json and run "bun scripts/update-builtin-pins.ts".`,
      );
    }
  }
}

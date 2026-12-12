// For tests: a tar written by hand, so that a test says exactly what an archive holds, also
// what no packer would write.

export interface TarEntry {
  path: string;
  /** `0` a file (when nothing is said), `5` a folder, `x` and `g` pax headers, anything else as it is. */
  kind?: string;
  content?: Uint8Array | string;
  /** The size the header says, when it is to be another than the content's. */
  size?: number;
  /** The size field as it is written, when it is to be no number a tar has. */
  sizeText?: string;
  /** The prefix field of ustar, for a path longer than a name. */
  prefix?: string;
  /** What the magic field holds, in place of `ustar` and a NUL; and the version after it, in place of `00`. */
  magic?: string;
  version?: string;
  /** A checksum that is wrong. */
  badSum?: boolean;
}

const BLOCK = 512;
const bytesOf = (value: Uint8Array | string | undefined): Uint8Array => (value === undefined ? new Uint8Array(0) : typeof value === "string" ? new TextEncoder().encode(value) : value);

function header(entry: TarEntry, size: number): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const put = (text: string | Uint8Array, at: number, length: number) => block.set(bytesOf(text).subarray(0, length), at);
  put(entry.path, 0, 100);
  put("0000644\0", 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(entry.sizeText ?? `${(entry.size ?? size).toString(8).padStart(11, "0")}\0`, 124, 12);
  put("00000000000\0", 136, 12);
  put("        ", 148, 8);
  put(entry.kind ?? "0", 156, 1);
  put(entry.magic ?? "ustar\0", 257, 6);
  put(entry.version ?? "00", 263, 2);
  if (entry.prefix !== undefined) put(entry.prefix, 345, 155);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(`${(entry.badSum ? sum + 1 : sum).toString(8).padStart(6, "0")}\0 `, 148, 8);
  return block;
}

/** The records of a pax header. */
export function pax(records: Record<string, string>): string {
  return Object.entries(records)
    .map(([key, value]) => {
      const body = ` ${key}=${value}\n`;
      let length = Buffer.byteLength(body) + 1;
      while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
      return `${length}${body}`;
    })
    .join("");
}

/** A tar of these entries, ended as a tar ends unless `end` says otherwise. */
export function tar(entries: TarEntry[], end: Uint8Array = new Uint8Array(2 * BLOCK)): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const content = bytesOf(entry.content);
    parts.push(header(entry, content.length), content, new Uint8Array((BLOCK - (content.length % BLOCK)) % BLOCK));
  }
  parts.push(end);
  return Buffer.concat(parts);
}

/** The archive as it is sent: gzip of a tar, and its digest as it is named. */
export function archive(entries: TarEntry[], end?: Uint8Array): { bytes: Uint8Array; digest: string } {
  return named(Bun.gzipSync(tar(entries, end) as Uint8Array<ArrayBuffer>));
}

export function named(bytes: Uint8Array): { bytes: Uint8Array; digest: string } {
  return { bytes, digest: `sha256-${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}` };
}

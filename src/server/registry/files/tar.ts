// G18: an archive read as it comes. What is given here is what the archive unpacks to, a
// piece at a time; nothing of it is kept but the paths, and nothing is written. One tar,
// ustar or pax: files and folders, a pax header before one, and after the tar's end
// nothing but zeros. Anything else is `files.invalid`, as soon as it is seen.

import { AtomError } from "../../../../contract/model";
import { folded, partsOf } from "./paths";

/** G18: an archive holds at most this many entries, headers among them. */
export const ENTRIES_AT_MOST = 10_000;
/** G18: a pax header is at most this long. */
export const PAX_BYTES = 64 * 1024;
/** G18: the paths of an archive, and of the folders they lie in, are at most this much text together. */
export const PATHS_BYTES = 4 * 1024 * 1024;

/**
 * G18: the keys a pax header may hold. `path` is taken and `size` is held to the entry's own;
 * the others say when, whose and in which letters, and are passed over. Every other key is
 * refused: some readers take an entry's name, its content or what it is from keys of their
 * own (`GNU.sparse.name`, `SCHILY.xattr.*`), and what is checked here has to be what is unpacked.
 */
const PAX_KEYS = new Set(["path", "size", "mtime", "atime", "ctime", "uid", "gid", "uname", "gname", "comment", "charset", "hdrcharset"]);
/** The header of POSIX: `ustar`, a NUL, and the version `00`. In no other is the field before a name a part of its path for every reader. */
const USTAR = "ustar\u000000";

const BLOCK = 512;

function invalid(what: string): AtomError {
  return new AtomError("files.invalid", what);
}

// A mark of byte order is a character of the text as any other: it is not taken off, so that a path is what was written.
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function utf8(bytes: Uint8Array, what: string): string {
  try {
    return text.decode(bytes);
  } catch {
    throw invalid(`${what}: not UTF-8`);
  }
}

/** A field of a header: text up to its first NUL. */
function field(header: Uint8Array, from: number, length: number): Uint8Array {
  const part = header.subarray(from, from + length);
  const end = part.indexOf(0);
  return end === -1 ? part : part.subarray(0, end);
}

/** A number of a header: octal digits, ended by a space or a NUL. No other way of writing one is taken. */
function octal(header: Uint8Array, from: number, length: number, what: string): number {
  const digits = utf8(field(header, from, length), what).trim();
  if (!/^[0-7]{1,12}$/.test(digits)) throw invalid(`${what}: not an octal number`);
  return Number.parseInt(digits, 8);
}

/** The records of a pax header: `<length> <key>=<value>\n`, the length counting itself. */
function paxRecords(bytes: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    if (space === -1 || space - at > 9) throw invalid("a pax header: a record without its length");
    const said = utf8(bytes.subarray(at, space), "a pax header");
    if (!/^[1-9][0-9]*$/.test(said)) throw invalid("a pax header: a record without its length");
    const end = at + Number(said);
    if (end > bytes.length || end <= space + 1 || bytes[end - 1] !== 0x0a) throw invalid("a pax header: a record that is not as long as it says");
    const record = bytes.subarray(space + 1, end - 1);
    const equals = record.indexOf(0x3d);
    if (equals <= 0) throw invalid("a pax header: a record without a key");
    const key = utf8(record.subarray(0, equals), "a pax header");
    if (key === "linkpath") throw invalid("a pax header that names a link");
    if (!PAX_KEYS.has(key)) throw invalid("a pax header with a key that is not taken");
    // What a key says is read only when it is taken: a value of another key may be any bytes.
    if (key === "path" || key === "size") records.set(key, utf8(record.subarray(equals + 1), `a pax header: ${key}`));
    at = end;
  }
  return records;
}

/** What an archive was found to hold. */
export interface Read {
  /** How many files. */
  count: number;
  /** How many bytes it unpacks to. */
  bytes: number;
}

/** GW12: what the reader found: a file or a folder, by its path as the archive writes it, and where a file's bytes lie in what unpacks. */
export type Found = (path: string, at: number, size: number, folder: boolean) => void;

/**
 * G18: the reader of what an archive unpacks to. `push` each piece as it comes, then `end`.
 * It stops, by throwing, at the first thing an archive may not hold, at one entry too many
 * (`files.too_many`) and at one byte too many (`files.too_large`).
 */
export class TarReader {
  readonly #most: number;
  #bytes = 0;
  #entries = 0;
  #files = 0;
  /** What is left of a block that came in pieces. */
  #held: Uint8Array = new Uint8Array(0);
  /** The bytes of the entry being read that are still to come, with their padding. */
  #skip = 0;
  /** The content of a pax header being read, when one is. */
  #pax: { global: boolean; parts: Uint8Array[]; left: number } | null = null;
  /** What the pax header before the next entry said. */
  #next: Map<string, string> | null = null;
  /** The tar has ended: only zeros may follow. */
  #ended = false;
  #zeroBlocks = 0;
  /** The paths seen, folded: of files, of folders an entry names, and of folders a path lies in. */
  readonly #filePaths = new Set<string>();
  readonly #namedFolders = new Set<string>();
  readonly #folders = new Set<string>();
  /** How much text those hold. */
  #kept = 0;

  readonly #found: Found | undefined;

  constructor(mostBytes: number, found?: Found) {
    this.#most = mostBytes;
    this.#found = found;
  }

  push(piece: Uint8Array): void {
    // Where this piece begins in what unpacks.
    const before = this.#bytes;
    this.#bytes += piece.length;
    if (this.#bytes > this.#most) throw new AtomError("files.too_large", "an archive that unpacks to more than is taken");
    let at = 0;
    while (at < piece.length) {
      if (this.#ended) {
        // G18: after the tar's end, nothing but zeros, to the very end of what unpacks.
        for (let i = at; i < piece.length; i++) if (piece[i] !== 0) throw invalid("something after the end of the tar");
        return;
      }
      if (this.#skip > 0) {
        const take = Math.min(this.#skip, piece.length - at);
        if (this.#pax !== null && this.#pax.left > 0) {
          const content = Math.min(this.#pax.left, take);
          this.#pax.parts.push(piece.slice(at, at + content));
          this.#pax.left -= content;
        }
        this.#skip -= take;
        at += take;
        if (this.#skip === 0 && this.#pax !== null) this.#paxRead();
        continue;
      }
      // A header: one block, which may come in pieces.
      const need = BLOCK - this.#held.length;
      const take = Math.min(need, piece.length - at);
      const block = this.#held.length === 0 && take === BLOCK ? piece.subarray(at, at + BLOCK) : Buffer.concat([this.#held, piece.subarray(at, at + take)]);
      at += take;
      if (block.length < BLOCK) {
        this.#held = block;
        continue;
      }
      this.#held = new Uint8Array(0);
      this.#header(block, before + at);
    }
  }

  end(): Read {
    if (!this.#ended) throw invalid("a tar that does not end");
    return { count: this.#files, bytes: this.#bytes };
  }

  /** `after` is where what follows the header lies in what unpacks: a file's bytes. */
  #header(block: Uint8Array, after: number): void {
    if (block.every(byte => byte === 0)) {
      // Two blocks of zeros end a tar.
      if (++this.#zeroBlocks === 2) {
        if (this.#next !== null) throw invalid("a pax header before no entry");
        this.#ended = true;
      }
      return;
    }
    if (this.#zeroBlocks > 0) throw invalid("something after a block of zeros");
    if (++this.#entries > ENTRIES_AT_MOST) throw new AtomError("files.too_many", `an archive of more than ${ENTRIES_AT_MOST} entries`);

    // The sum of the header's bytes, its own field read as spaces.
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
    if (octal(block, 148, 8, "a header's checksum") !== sum) throw invalid("a header whose checksum is another");
    if (utf8(block.subarray(257, 265), "a header") !== USTAR) throw invalid("a tar that is not ustar or pax");
    const size = octal(block, 124, 12, "a header's size");
    const kind = String.fromCharCode(block[156]!);
    const padded = Math.ceil(size / BLOCK) * BLOCK;

    if (kind === "x" || kind === "g") {
      if (this.#next !== null) throw invalid("two pax headers before one entry");
      if (size > PAX_BYTES) throw invalid("a pax header that is too long");
      this.#pax = { global: kind === "g", parts: [], left: size };
      this.#skip = padded;
      if (padded === 0) this.#paxRead();
      return;
    }
    const folder = kind === "5";
    if (!folder && kind !== "0" && kind !== "\0") throw invalid("an entry that is neither a file nor a folder");
    if (folder && size !== 0) throw invalid("a folder with content");

    const said = this.#next;
    this.#next = null;
    // G18: a size in a pax header is taken when it is the size the entry's own header says.
    if (said?.has("size") && said.get("size") !== String(size)) throw invalid("a pax header whose size is another than the entry's");
    const prefix = utf8(field(block, 345, 155), "a path");
    const name = utf8(field(block, 0, 100), "a path");
    const path = said?.get("path") ?? (prefix === "" ? name : `${prefix}/${name}`);
    const parts = this.#path(path, folder);
    this.#found?.(parts.join("/"), after, size, folder);
    if (!folder) this.#files++;
    this.#skip = padded;
  }

  #paxRead(): void {
    const pax = this.#pax!;
    this.#pax = null;
    const records = paxRecords(Buffer.concat(pax.parts));
    // A global header is passed over; what it would say of a path or a size, it would say of every entry.
    if (pax.global) {
      if (records.has("path") || records.has("size")) throw invalid("a global pax header that names a path or a size");
      return;
    }
    this.#next = records;
  }

  #path(path: string, folder: boolean): string[] {
    const parts = partsOf(path, folder);
    if (parts === null) throw invalid("a path an archive may not hold");
    const whole = folded(parts.join("/"));
    // No two paths are one, and no file is a folder of another path.
    if (this.#filePaths.has(whole) || this.#namedFolders.has(whole)) throw invalid("two paths that are one");
    if (!folder && this.#folders.has(whole)) throw invalid("a file that is a folder of another path");
    // From the folder it lies in upwards, to the first that is known: what is above a known folder is known too.
    for (let i = parts.length - 1; i >= 1; i--) {
      const above = folded(parts.slice(0, i).join("/"));
      if (this.#filePaths.has(above)) throw invalid("a file that is a folder of another path");
      if (this.#folders.has(above)) break;
      this.#keep(this.#folders, above);
    }
    if (folder) {
      this.#namedFolders.add(whole);
      if (!this.#folders.has(whole)) this.#keep(this.#folders, whole);
    } else {
      this.#keep(this.#filePaths, whole);
    }
    return parts;
  }

  /** G18: a path is kept to hold the next ones against; of so many, so long and so deep that they are too much to keep, the archive is refused. */
  #keep(paths: Set<string>, path: string): void {
    this.#kept += Buffer.byteLength(path);
    if (this.#kept > PATHS_BYTES) throw new AtomError("files.too_many", "an archive whose paths are too much together");
    paths.add(path);
  }
}

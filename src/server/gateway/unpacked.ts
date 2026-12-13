// GW12: a file is read out of the archive where it lies. An archive's gzip is unpacked once
// into one file, with where each file lies in it; a file is then answered from its place in
// that one file, and no name in an archive becomes a name on Atom's disk. What is unpacked is
// derived: it is kept for one run of Atom, goes with its archive, and is held to a limit.

import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { AtomError } from "../../../contract/model";
import type { Files } from "../registry/files/folder";
import { TarReader } from "../registry/files/tar";

/** GW12: what was made within this many minutes is not removed for room. */
export const KEEP_MINUTES = 10;
/** GW12: at most this many archives are being unpacked at once. */
export const AT_ONCE = 2;
/** How many archives' sizes are remembered, so that one that cannot be kept is not unpacked to learn it again. */
const SIZES_AT_MOST = 10_000;

/** Where a file lies in what its archive unpacks to. */
export interface Place {
  at: number;
  size: number;
}

/** An archive, unpacked: its files by their paths as the archive writes them, and the folders they lie in. */
export interface Opened {
  /** How many bytes it unpacked to. */
  size: number;
  files: ReadonlyMap<string, Place>;
  folders: ReadonlySet<string>;
  /** The bytes of a file from `from` up to `to`, to answer with. */
  part(place: Place, from?: number, to?: number): Blob | Uint8Array;
}

export interface Limits {
  /** All that is unpacked together, in bytes. */
  all: number;
  /** The most one archive unpacks to, in bytes (G18). */
  one: number;
  /** The room the disk has to have left for one to be made, in bytes (G21). */
  free: number;
  keepMs: number;
  atOnce: number;
  now(): number;
}

export interface Unpacked {
  /**
   * GW12: the archive of a digest, unpacked: made when it is not there, once though many ask
   * at once. `files.busy`, with the seconds to wait, when no more can be unpacked now;
   * `files.no_space` when the disk has not the room; `address.unknown` when the archive
   * went while it was made.
   */
  of(digest: string): Promise<Opened>;
  /** It goes with its archive. */
  drop(digest: string): void;
  has(digest: string): boolean;
  /** How many bytes are unpacked now. */
  bytes(): number;
}

/** What holds the bytes of one unpacked archive. */
interface Holder {
  part(at: number, size: number): Blob | Uint8Array;
  /** Whether it is there, and as long as it was made. */
  intact(size: number): boolean;
  remove(): void;
}

interface Sink {
  write(piece: Uint8Array): void;
  done(): Holder;
  drop(): void;
}

interface Kept {
  opened: Opened;
  holder: Holder;
  made: number;
  read: number;
}

/** GW12: beside the archives, in a folder of its own; in memory for a store in memory. */
export function openUnpacked(archives: Files, folder: string | null, limits: Limits): Unpacked {
  const begin = folder === null ? inMemory() : onDisk(join(folder, "unpacked"));
  const kept = new Map<string, Kept>();
  const sizes = new Map<string, number>();
  const making = new Map<string, Promise<Opened>>();
  let total = 0;

  const forget = (digest: string): void => {
    const one = kept.get(digest);
    if (one === undefined) return;
    kept.delete(digest);
    total -= one.opened.size;
    one.holder.remove();
  };
  /** What was made long enough ago to be removed for room. */
  const old = (one: Kept): boolean => one.made <= limits.now() - limits.keepMs;
  /** Whether `size` more could be kept, once what may be removed is. */
  const fits = (size: number): boolean => {
    let room = limits.all - total;
    for (const one of kept.values()) if (old(one)) room += one.opened.size;
    return size <= room;
  };
  /** Past the limit, the one read longest ago goes first: never `digest`, nor what was made too lately. */
  const makeRoom = (digest: string): boolean => {
    const removable = [...kept].filter(([name, one]) => name !== digest && old(one)).sort((a, b) => a[1].read - b[1].read);
    for (const [name] of removable) {
      if (total <= limits.all) break;
      forget(name);
    }
    return total <= limits.all;
  };
  /** How long until room can be made: until the one made longest ago may be removed. */
  const wait = (): string => {
    let soonest = limits.keepMs;
    for (const one of kept.values()) soonest = Math.min(soonest, one.made + limits.keepMs - limits.now());
    return String(Math.max(1, Math.ceil(soonest / 1000)));
  };

  async function make(digest: string): Promise<Opened> {
    const files = new Map<string, Place>();
    const folders = new Set<string>();
    // The reader that judged the archive when it was sent (G18) says where each file lies.
    const tar = new TarReader(limits.one, (path, at, size, folder) => {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
      if (folder) folders.add(path);
      else files.set(path, { at, size });
    });
    const sink = begin();
    let size = 0;
    try {
      const gunzip = createGunzip();
      const unpacking = (async () => {
        for await (const piece of gunzip) {
          tar.push(piece as Uint8Array);
          sink.write(piece as Uint8Array);
          size += (piece as Uint8Array).length;
        }
      })();
      unpacking.catch(() => {});
      const body = archives.body(digest);
      const pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array> = body instanceof Uint8Array ? [body] : (body.stream() as unknown as AsyncIterable<Uint8Array>);
      for await (const piece of pieces) {
        // The unpacking keeps step with the reading: a piece is not taken before the one before it was unpacked.
        const written = new Promise<void>((done, failed) => gunzip.write(piece, error => (error ? failed(error) : done())));
        await Promise.race([written, unpacking]);
      }
      gunzip.end();
      await unpacking;
      tar.end();
    } catch (error) {
      sink.drop();
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOSPC" || code === "EDQUOT") throw new AtomError("files.no_space", "the disk of the archives is full", error);
      // It was read when it was sent (G18): one that cannot be read now is a fault of Atom's own.
      throw new Error(`the archive ${digest} could not be unpacked`, { cause: error });
    }
    const holder = sink.done();
    // One being made when its archive goes, goes too.
    if (!archives.has(digest)) {
      holder.remove();
      throw new AtomError("address.unknown");
    }
    const opened: Opened = { size, files, folders, part: (place, from = 0, to = place.size) => holder.part(place.at + from, to - from) };
    if (sizes.size >= SIZES_AT_MOST) sizes.delete(sizes.keys().next().value!);
    sizes.set(digest, size);
    kept.set(digest, { opened, holder, made: limits.now(), read: limits.now() });
    total += size;
    if (!makeRoom(digest)) {
      forget(digest);
      throw new AtomError("files.busy", wait());
    }
    return opened;
  }

  return {
    // Not `async`: what is asked before the unpacking begins is asked at once, so that two who ask together make it once.
    of(digest) {
      const there = kept.get(digest);
      if (there !== undefined) {
        if (there.holder.intact(there.opened.size)) {
          there.read = limits.now();
          return Promise.resolve(there.opened);
        }
        // Missing, or not as long as it was made: it is made again.
        forget(digest);
      }
      const running = making.get(digest);
      if (running !== undefined) return running;
      try {
        if (making.size >= limits.atOnce) throw new AtomError("files.busy", "1");
        // One that was unpacked before and cannot be kept now is not unpacked to learn that again.
        const known = sizes.get(digest);
        if (known !== undefined && !fits(known)) throw new AtomError("files.busy", wait());
        const room = archives.room();
        if (room !== null && room < limits.free) throw new AtomError("files.no_space");
      } catch (error) {
        return Promise.reject(error);
      }
      const made = make(digest).finally(() => making.delete(digest));
      making.set(digest, made);
      return made;
    },
    drop: forget,
    has: digest => kept.has(digest),
    bytes: () => total,
  };
}

function onDisk(folder: string): () => Sink {
  // What stands there and is no folder of its own, a link among them, is not followed.
  const there = (): boolean => {
    let is;
    try {
      is = lstatSync(folder);
    } catch {
      return false;
    }
    if (!is.isDirectory()) throw new AtomError("settings.invalid", `files: ${folder} is not a folder`);
    return true;
  };
  // GW12: what is unpacked is kept for one run: what an earlier run left is removed.
  if (there()) for (const name of readdirSync(folder)) rmSync(join(folder, name), { force: true, recursive: true });
  return () => {
    // Made when the first archive is unpacked, its owner's alone, as the folder of the archives it lies in (G21).
    if (!there()) mkdirSync(folder, { mode: 0o700 });
    // "wx": never over a file that is there; for its owner alone.
    const making = join(folder, `making-${crypto.randomUUID()}`);
    const path = join(folder, `${crypto.randomUUID()}.tar`);
    let at: number | null = openSync(making, "wx", 0o600);
    const close = () => {
      if (at !== null) closeSync(at);
      at = null;
    };
    return {
      write(piece) {
        for (let done = 0; done < piece.length; ) done += writeSync(at!, piece, done);
      },
      done() {
        close();
        renameSync(making, path);
        return {
          // A part that is nothing is no part of a file to the platform.
          part: (from, size) => (size === 0 ? new Uint8Array(0) : Bun.file(path).slice(from, from + size)),
          intact(size) {
            try {
              return statSync(path).size === size;
            } catch {
              return false;
            }
          },
          remove() {
            try {
              unlinkSync(path);
            } catch {
              // Gone already.
            }
          },
        };
      },
      drop() {
        close();
        try {
          unlinkSync(making);
        } catch {
          // Never written.
        }
      },
    };
  };
}

function inMemory(): () => Sink {
  return () => {
    const pieces: Uint8Array[] = [];
    return {
      write: piece => void pieces.push(piece.slice()),
      done() {
        const bytes = Buffer.concat(pieces);
        pieces.length = 0;
        return { part: (from, size) => bytes.subarray(from, from + size), intact: () => true, remove() {} };
      },
      drop: () => void (pieces.length = 0),
    };
  };
}

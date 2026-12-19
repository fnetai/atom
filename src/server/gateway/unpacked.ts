// GW12: a file is read out of the archive where it lies. An archive's gzip is unpacked once
// into one file, with where each file lies in it; a file is then answered from its place in
// that one file, and no name in an archive becomes a name on Atom's disk. What is unpacked is
// derived: it goes with its archive, is made again when it is missing, and is held to a limit.

import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { AtomError } from "../../../contract/model";
import type { Files } from "../registry/files/folder";
import { TarReader } from "../registry/files/tar";

/** GW12: what was made within this many minutes is not removed for room. */
export const KEEP_MINUTES = 10;
/** GW12: of what one owner (a scope of the registry) has unpacked, so much of the limit is kept from going for those minutes: one part in this many. */
export const SHARES = 4;
/** GW12: at most this many archives are being unpacked at once. */
export const AT_ONCE = 2;
/** GW12: how much the last so many archives unpacked to is remembered, so that one that does not fit is not unpacked to learn it again. */
export const SIZES_AT_MOST = 10_000;
/** GW12: what a making left behind longer ago than this goes when Atom starts; one begun since may be another Atom's, on its way. */
const MAKING_MS = 60 * 60 * 1000;

const UNPACKED = /^(sha256-[0-9a-f]{64})\.([0-9a-f]{64})\.tar$/;
const MAKING = "making-";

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
  /** All that is kept unpacked together, in bytes. */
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
   * went while it was made. `owner` is whose it is counted as: the scope it was published in.
   */
  of(digest: string, owner: string): Promise<Opened>;
  /** It goes with its archive. */
  drop(digest: string): void;
  has(digest: string): boolean;
  /** What is unpacked of it now, when it is: nothing is made, and it is not read for it. */
  peek(digest: string): Opened | null;
  /** How many bytes are unpacked now. */
  bytes(): number;
}

/** What holds the bytes of one unpacked archive. */
export interface Holder {
  part(at: number, size: number): Blob | Uint8Array;
  /** Whether it is there, and as long as it was made. */
  intact(size: number): boolean;
  remove(): void;
}

export interface Sink {
  write(piece: Uint8Array): void;
  /** All of it was written: it gets its name, which says what it is: its archive's digest, and `sum`, the SHA-256 of its own bytes. */
  done(sum: string): Holder;
  drop(): void;
}

/** Where what is unpacked is kept: a folder, or memory. */
export interface Store {
  /** A new one begins, for the archive of this digest. */
  begin(digest: string): Sink;
  /** One that is there already, made by an earlier run or by another Atom on the same store: its bytes, to be read again, and the sum its name says they have. */
  found(digest: string): { pieces: AsyncIterable<Uint8Array>; holder: Holder; sum: string } | null;
  /** Whatever is there under an archive's digest goes, read by this Atom or not. */
  remove(digest: string): void;
}

interface Kept {
  opened: Opened;
  holder: Holder;
  owner: string;
  made: number;
  read: number;
}

/**
 * GW12: beside the archives, in a folder of its own (`unpacked` in theirs); in memory for a
 * store in memory. `store` is where: a folder, memory (null), or, for tests, a store of
 * their own.
 */
export function openUnpacked(archives: Files, store: string | null | Store, limits: Limits): Unpacked {
  const at = store === null ? inMemory() : typeof store === "string" ? onDisk(join(store, "unpacked"), archives, limits.all) : store;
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
  /**
   * What is kept from going for room now: what was made within the keeping time, the newest
   * first, for as long as what one owner has of it is within its share of the limit. So no
   * owner keeps more than a share of the limit from going, whoever asks for it and however often.
   */
  const held = (): Set<Kept> => {
    const young = [...kept.values()].filter(one => one.made > limits.now() - limits.keepMs).sort((a, b) => b.made - a.made);
    const share = limits.all / SHARES;
    const has = new Map<string, number>();
    const holding = new Set<Kept>();
    const past = new Set<string>();
    for (const one of young) {
      if (past.has(one.owner)) continue;
      const sum = (has.get(one.owner) ?? 0) + one.opened.size;
      // The newest first, and no further than the first that would pass the share: what an owner made before that is not kept.
      if (sum > share) {
        past.add(one.owner);
        continue;
      }
      has.set(one.owner, sum);
      holding.add(one);
    }
    return holding;
  };
  /** Whether `size` more could be kept, once what may be removed is. */
  const fits = (size: number): boolean => {
    const holding = held();
    let room = limits.all - total;
    for (const one of kept.values()) if (!holding.has(one)) room += one.opened.size;
    return size <= room;
  };
  /** Past the limit, the one read longest ago goes first: never `digest`, nor what is kept from going. */
  const makeRoom = (digest: string): boolean => {
    const holding = held();
    const removable = [...kept].filter(([name, one]) => name !== digest && !holding.has(one)).sort((a, b) => a[1].read - b[1].read);
    for (const [name] of removable) {
      if (total <= limits.all) break;
      forget(name);
    }
    return total <= limits.all;
  };
  /** How long until room can be made: until the one made longest ago that is kept from going may go. */
  const wait = (): string => {
    let soonest = limits.keepMs;
    for (const one of held()) soonest = Math.min(soonest, one.made + limits.keepMs - limits.now());
    return String(Math.max(1, Math.ceil(soonest / 1000)));
  };

  /** The reader that judged the archive when it was sent (G18) says where each file lies. */
  const reader = (files: Map<string, Place>, folders: Set<string>) =>
    new TarReader(limits.one, (path, at, size, folder) => {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
      if (folder) folders.add(path);
      else files.set(path, { at, size });
    });

  /**
   * One that is there already is read again from where it lies: nothing is unpacked for it.
   * It is taken only when its bytes are the bytes its name says, to the last: a disk that
   * lost what was written of it, or anything else under that name, is no such one.
   */
  async function again(digest: string): Promise<{ holder: Holder; size: number; files: Map<string, Place>; folders: Set<string> } | null> {
    const there = at.found(digest);
    if (there === null) return null;
    const files = new Map<string, Place>();
    const folders = new Set<string>();
    const tar = reader(files, folders);
    const sum = new Bun.CryptoHasher("sha256");
    let size = 0;
    try {
      for await (const piece of there.pieces) {
        tar.push(piece);
        sum.update(piece);
        size += piece.length;
      }
      tar.end();
      if (sum.digest("hex") !== there.sum) throw new Error("it is not what its name says");
    } catch {
      there.holder.remove();
      return null;
    }
    return { holder: there.holder, size, files, folders };
  }

  /** The archive's gzip, unpacked into a new one. */
  async function unpack(digest: string): Promise<{ holder: Holder; size: number; files: Map<string, Place>; folders: Set<string> }> {
    // GW12: making one asks the room an upload asks (G21); and its archive has to be there still.
    const room = archives.room();
    if (room !== null && room < limits.free) throw new AtomError("files.no_space");
    if (!(await archives.has(digest))) throw new AtomError("address.unknown");
    const files = new Map<string, Place>();
    const folders = new Set<string>();
    const tar = reader(files, folders);
    const sink = at.begin(digest);
    const sum = new Bun.CryptoHasher("sha256");
    const gunzip = createGunzip();
    let size = 0;
    try {
      const unpacking = (async () => {
        for await (const piece of gunzip) {
          tar.push(piece as Uint8Array);
          sink.write(piece as Uint8Array);
          sum.update(piece as Uint8Array);
          size += (piece as Uint8Array).length;
        }
      })();
      unpacking.catch(() => {});
      const body = await archives.body(digest);
      const pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array> =
        body instanceof Uint8Array
          ? [body]
          : body instanceof Blob
            ? (body.stream() as unknown as AsyncIterable<Uint8Array>)
            : (body as unknown as AsyncIterable<Uint8Array>);
      for await (const piece of pieces) {
        // The unpacking keeps step with the reading: a piece is not taken before the one before it was unpacked.
        const written = new Promise<void>((done, failed) => gunzip.write(piece, error => (error ? failed(error) : done())));
        await Promise.race([written, unpacking]);
      }
      gunzip.end();
      await unpacking;
      tar.end();
      return { holder: sink.done(sum.digest("hex")), size, files, folders };
    } catch (error) {
      sink.drop();
      gunzip.destroy();
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // GW12: a disk that fills while one is made is an answer, as it is of an upload (G21).
      if (code === "ENOSPC" || code === "EDQUOT") throw new AtomError("files.no_space", "the disk of the archives is full", error);
      // It was read when it was sent (G18): one that cannot be read now is a fault of Atom's own.
      throw new Error(`the archive ${digest} could not be unpacked`, { cause: error });
    }
  }

  async function make(digest: string, owner: string): Promise<Opened> {
    const { holder, size, files, folders } = (await again(digest)) ?? (await unpack(digest));
    // One being made when its archive goes, goes too.
    if (!(await archives.has(digest))) {
      holder.remove();
      throw new AtomError("address.unknown");
    }
    const opened: Opened = { size, files, folders, part: (place, from = 0, to = place.size) => holder.part(place.at + from, to - from) };
    if (sizes.size >= SIZES_AT_MOST && !sizes.has(digest)) sizes.delete(sizes.keys().next().value!);
    sizes.set(digest, size);
    kept.set(digest, { opened, holder, owner, made: limits.now(), read: limits.now() });
    total += size;
    if (!makeRoom(digest)) {
      forget(digest);
      throw new AtomError("files.busy", wait());
    }
    return opened;
  }

  return {
    // Not `async`: what is asked before the unpacking begins is asked at once, so that two who ask together make it once.
    of(digest, owner) {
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
        // A third unpacking is told to ask again in a second.
        if (making.size >= limits.atOnce) throw new AtomError("files.busy", "1");
        // One that was unpacked before and does not fit now is not unpacked to learn that again.
        const known = sizes.get(digest);
        if (known !== undefined && !fits(known)) throw new AtomError("files.busy", wait());
      } catch (error) {
        return Promise.reject(error);
      }
      const made = make(digest, owner).finally(() => making.delete(digest));
      making.set(digest, made);
      return made;
    },
    // It goes with its archive: what this Atom has of it, and what lies there of it that it has not read.
    drop(digest) {
      forget(digest);
      at.remove(digest);
    },
    has: digest => kept.has(digest),
    peek: digest => kept.get(digest)?.opened ?? null,
    bytes: () => total,
  };
}

function onDisk(folder: string, archives: Files, all: number): Store {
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
  const pathOf = (digest: string, sum: string) => join(folder, `${digest}.${sum}.tar`);
  const unlink = (path: string) => {
    try {
      unlinkSync(path);
    } catch {
      // Gone already.
    }
  };
  const holderOf = (path: string): Holder => ({
    // A part that is nothing is no part of a file to the platform.
    part: (from, size) => (size === 0 ? new Uint8Array(0) : Bun.file(path).slice(from, from + size)),
    intact(size) {
      try {
        return lstatSync(path).isFile() && statSync(path).size === size;
      } catch {
        return false;
      }
    },
    remove: () => unlink(path),
  });
  // GW12: when Atom starts, one whose archive is gone is removed, and what a making left behind long ago; and of those
  // that are left, the ones made longest ago past the limit, so that what earlier runs unpacked does not gather there.
  if (there()) {
    const stale = Date.now() - MAKING_MS;
    const left: { path: string; size: number; made: number }[] = [];
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const digest = UNPACKED.exec(name)?.[1];
      try {
        const is = lstatSync(path);
        const missingLocal = digest !== undefined && !archives.shared && !archives.has(digest);
        if (missingLocal) unlink(path);
        else if (digest !== undefined && is.isFile()) left.push({ path, size: is.size, made: is.mtimeMs });
        else if (name.startsWith(MAKING) && is.mtimeMs < stale) unlink(path);
      } catch {
        // Gone already: another Atom's, which took it away itself.
      }
    }
    let sum = 0;
    for (const one of left.sort((a, b) => b.made - a.made)) {
      sum += one.size;
      if (sum > all) unlink(one.path);
    }
  }
  /** What lies there under an archive's digest. */
  const under = (digest: string): { path: string; sum: string }[] => {
    if (!there()) return [];
    const found: { path: string; sum: string }[] = [];
    for (const name of readdirSync(folder)) {
      const named = UNPACKED.exec(name);
      if (named !== null && named[1] === digest) found.push({ path: join(folder, name), sum: named[2]! });
    }
    return found;
  };
  return {
    begin(digest) {
      // Made when the first archive is unpacked, its owner's alone, as the folder of the archives it lies in (G21).
      if (!there()) mkdirSync(folder, { mode: 0o700 });
      // "wx": never over a file that is there; for its owner alone.
      const making = join(folder, `${MAKING}${crypto.randomUUID()}`);
      let at: number | null = openSync(making, "wx", 0o600);
      const close = () => {
        if (at !== null) closeSync(at);
        at = null;
      };
      return {
        write(piece) {
          for (let done = 0; done < piece.length; ) done += writeSync(at!, piece, done);
        },
        // Whole, it is given its name: its archive's digest and the sum of its own bytes, and nothing the archive holds.
        done(sum) {
          close();
          renameSync(making, pathOf(digest, sum));
          return holderOf(pathOf(digest, sum));
        },
        drop() {
          close();
          unlink(making);
        },
      };
    },
    found(digest) {
      for (const { path, sum } of under(digest)) {
        try {
          if (!lstatSync(path).isFile()) continue;
        } catch {
          continue;
        }
        return { pieces: Bun.file(path).stream() as unknown as AsyncIterable<Uint8Array>, holder: holderOf(path), sum };
      }
      return null;
    },
    remove(digest) {
      for (const { path } of under(digest)) unlink(path);
    },
  };
}

function inMemory(): Store {
  return {
    begin() {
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
    },
    found: () => null,
    remove() {},
  };
}

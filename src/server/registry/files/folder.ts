// G21, CL8: where the registry's archives are kept: a local/shared POSIX folder, an S3 or
// workload-identity HTTPS object store (`object.ts`), or, for a store in memory, in memory.
// Nothing here knows of the store: which archives there should be is said by the atoms (waiting.ts).

import { closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, statfsSync, statSync, unlinkSync, writeSync } from "node:fs";
import { AtomError } from "../../../../contract/model";
import { join } from "node:path";

/** An archive as it is being sent: written as it comes, under a name of its own. */
export interface Incoming {
  write(piece: Uint8Array): void;
  /** All of it has come: it is synced, and ready to be given its digest's name. */
  finish(): void;
  /** It is not kept: what was written of it goes. */
  drop(): void;
}

/** CL8: a kept archive entry with its `mtime` / `LastModified` timestamp for 20-minute grace GC. */
export interface KeptArchive {
  digest: string;
  modifiedAt: number | null;
}

export interface Files {
  /** CL8: true when shared across replicas (object store or shared POSIX volume with `AVIOOS_CACHE`). */
  readonly shared?: boolean;
  /** G21, CL8: a new archive begins, in local scratch (`AVIOOS_CACHE/incoming` or the folder itself). */
  begin(): Incoming;
  /** G21, CL8: the archive gets its digest's name (sync on local disk, async on object storage). */
  keep(incoming: Incoming, digest: string): void | Promise<void>;
  has(digest: string): boolean | Promise<boolean>;
  remove(digest: string): void | Promise<void>;
  /** CL8: removes `digest` only if its `mtime`/`LastModified` is strictly older than `olderThanMs` (20-min grace GC). */
  removeIfOlder?(digest: string, olderThanMs: number): Promise<boolean>;
  /** G20, CL8: the bytes of an archive, optionally sliced to inclusive byte range `[start, end]`. */
  body(digest: string, range?: { start: number; end: number }): Blob | Uint8Array | ReadableStream<Uint8Array> | Promise<Blob | Uint8Array | ReadableStream<Uint8Array>>;
  /** G21: how much room the local disk of the archives/scratch has left, in bytes; null for memory. */
  room(): number | null;
  /** The digests of the archives that are kept. What an upload left behind before `stale` goes. */
  kept(stale: number): string[] | Promise<string[]>;
  /** CL8: kept archives with `mtime` / `LastModified` timestamps for race-free 20-minute grace GC. */
  keptEntries?(stale: number): Promise<KeptArchive[]>;
}

const DIGEST = /^sha256-[0-9a-f]{64}$/;
const BEGUN = "incoming-";

function ensurePrivateFolder(folder: string, label: string): void {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new AtomError("settings.invalid", `${label}: ${folder} is not a folder that can be made`, error);
  }
  const is = statSync(folder);
  if (!is.isDirectory()) throw new AtomError("settings.invalid", `${label}: ${folder} is not a folder`);
  if (process.getuid && is.uid !== process.getuid()) throw new AtomError("settings.invalid", `${label}: ${folder} belongs to another user`);
  if ((is.mode & 0o077) !== 0) throw new AtomError("settings.invalid", `${label}: ${folder} can be opened or written by others than its owner`);
}

function checkDigest(digest: string): string {
  if (!DIGEST.test(digest)) throw new AtomError("input.invalid", "digest: sha256-<64 lowercase hex>");
  return digest;
}

export interface DiskFilesOptions {
  /** CL8: pod/container-local scratch directory (`AVIOOS_CACHE/incoming`) when `folder` is a shared volume. */
  scratchDir?: string;
  /** CL8: enables upload-before-lock and 20-minute grace GC for shared POSIX volumes. */
  shared?: boolean;
}

function onDisk(folder: string, opts: DiskFilesOptions = {}): Files {
  // G21, ST14: made when Atom starts if it is not there, for its owner alone to open. One that is there
  // and that others can open or write is refused: who can write there can put a link in an archive's place.
  ensurePrivateFolder(folder, "files");
  const scratchDir = opts.scratchDir ?? folder;
  if (scratchDir !== folder) {
    ensurePrivateFolder(scratchDir, "cache");
  }
  const sync = () => {
    const at = openSync(folder, "r");
    try {
      fsyncSync(at);
    } finally {
      closeSync(at);
    }
  };
  const paths = new WeakMap<Incoming, string>();
  const sweepDir = (dir: string, stale: number) => {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(BEGUN)) continue;
      try {
        if (lstatSync(join(dir, name)).mtimeMs < stale) unlinkSync(join(dir, name));
      } catch {
        // Gone already.
      }
    }
  };

  return {
    shared: opts.shared === true,
    begin() {
      const path = join(scratchDir, `${BEGUN}${crypto.randomUUID()}`);
      // "wx": never over a file that is there; for its owner alone.
      let at: number | null = openSync(path, "wx", 0o600);
      const incoming: Incoming = {
        write(piece) {
          for (let done = 0; done < piece.length; ) done += writeSync(at!, piece, done);
        },
        finish() {
          fsyncSync(at!);
          closeSync(at!);
          at = null;
        },
        drop() {
          if (at !== null) closeSync(at);
          at = null;
          try {
            unlinkSync(path);
          } catch {
            // It was given its name, or never written: nothing of it is left under this one.
          }
        },
      };
      paths.set(incoming, path);
      return incoming;
    },
    keep(incoming, digest) {
      checkDigest(digest);
      const src = paths.get(incoming)!;
      const dst = join(folder, digest);
      try {
        renameSync(src, dst);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "EXDEV") throw error;
        // Cross-filesystem move (`AVIOOS_CACHE` -> shared volume): atomic temp copy in destination folder, fsync, rename.
        const stage = join(folder, `${BEGUN}${crypto.randomUUID()}`);
        try {
          copyFileSync(src, stage);
          const fd = openSync(stage, "r+");
          try {
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          renameSync(stage, dst);
        } catch (copyError) {
          try {
            unlinkSync(stage);
          } catch {
            // Ignore cleanup failure.
          }
          throw copyError;
        }
        try {
          unlinkSync(src);
        } catch {
          // Ignore scratch cleanup failure.
        }
      }
      sync();
    },
    // A file, itself: what stands in an archive's place and is a link, or anything else, is no archive.
    has(digest) {
      if (!DIGEST.test(digest)) return false;
      try {
        return lstatSync(join(folder, digest)).isFile();
      } catch {
        return false;
      }
    },
    remove(digest) {
      if (!DIGEST.test(digest)) return;
      try {
        unlinkSync(join(folder, digest));
      } catch {
        // Gone already.
      }
      sync();
    },
    async removeIfOlder(digest, olderThanMs) {
      if (!DIGEST.test(digest)) return false;
      const p = join(folder, digest);
      try {
        const st = lstatSync(p);
        if (!st.isFile() || st.mtimeMs >= olderThanMs) return false;
        unlinkSync(p);
        sync();
        return true;
      } catch {
        return false;
      }
    },
    body(digest, range) {
      checkDigest(digest);
      const f = Bun.file(join(folder, digest));
      return range !== undefined ? f.slice(range.start, range.end + 1) : f;
    },
    room() {
      const disk = statfsSync(scratchDir);
      return disk.bavail * disk.bsize;
    },
    kept(stale) {
      if (scratchDir !== folder) sweepDir(scratchDir, stale);
      const digests: string[] = [];
      for (const name of readdirSync(folder)) {
        if (DIGEST.test(name)) digests.push(name);
        else if (name.startsWith(BEGUN)) {
          // One that went while this was looked at was another Atom's, which took it away itself.
          try {
            if (lstatSync(join(folder, name)).mtimeMs < stale) unlinkSync(join(folder, name));
          } catch {
            // Gone already.
          }
        }
      }
      return digests;
    },
    async keptEntries(stale) {
      if (scratchDir !== folder) sweepDir(scratchDir, stale);
      const entries: KeptArchive[] = [];
      for (const name of readdirSync(folder)) {
        const p = join(folder, name);
        if (DIGEST.test(name)) {
          try {
            const st = lstatSync(p);
            if (st.isFile()) entries.push({ digest: name, modifiedAt: st.mtimeMs });
          } catch {
            // Gone already.
          }
        } else if (name.startsWith(BEGUN)) {
          try {
            if (lstatSync(p).mtimeMs < stale) unlinkSync(p);
          } catch {
            // Gone already.
          }
        }
      }
      return entries;
    },
  };
}

function inMemory(): Files {
  const archives = new Map<string, Uint8Array>();
  const pieces = new WeakMap<Incoming, Uint8Array[]>();
  return {
    begin() {
      const incoming: Incoming = { write: piece => void pieces.get(incoming)!.push(piece.slice()), finish() {}, drop: () => void pieces.set(incoming, []) };
      pieces.set(incoming, []);
      return incoming;
    },
    keep: (incoming, digest) => void archives.set(digest, Buffer.concat(pieces.get(incoming)!)),
    has: digest => archives.has(digest),
    remove: digest => void archives.delete(digest),
    body: (digest, range) => {
      const bytes = archives.get(digest)!;
      return range !== undefined ? bytes.subarray(range.start, range.end + 1) : bytes;
    },
    room: () => null,
    kept: () => [...archives.keys()],
  };
}

/** G21, CL8: the folder the start settings name (optionally with `AVIOOS_CACHE` scratch/shared mode), or memory for a store in memory. */
export function openFiles(folder: string | null, opts?: DiskFilesOptions): Files {
  return folder === null ? inMemory() : onDisk(folder, opts);
}

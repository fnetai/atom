// G21: where the registry's archives are kept: a folder beside the store, each archive
// under its digest's name; or, for a store in memory, in memory. Nothing here knows of the
// store: which archives there should be is said by the atoms (waiting.ts).

import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, statfsSync, statSync, unlinkSync, writeSync } from "node:fs";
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

export interface Files {
  /** G21: a new archive begins, in the folder itself: a rename to another file system would fail. */
  begin(): Incoming;
  /** G21: the archive gets its digest's name, in place of one of that name, and the folder is synced. */
  keep(incoming: Incoming, digest: string): void;
  has(digest: string): boolean;
  remove(digest: string): void;
  /** The bytes of an archive, to answer with. */
  body(digest: string): Blob | Uint8Array;
  /** G21: how much room the disk of the archives has left, in bytes; nothing to say for a store in memory. */
  room(): number | null;
  /** The digests of the archives that are kept. What an upload left behind that was begun before `stale` goes: one begun since may be another Atom's, on its way. */
  kept(stale: number): string[];
}

const DIGEST = /^sha256-[0-9a-f]{64}$/;
const BEGUN = "incoming-";

function onDisk(folder: string): Files {
  // G21, ST14: made when Atom starts if it is not there, for its owner alone to open. One that is there
  // and that others can open or write is refused: who can write there can put a link in an archive's place.
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new AtomError("settings.invalid", `files: ${folder} is not a folder that can be made`, error);
  }
  const is = statSync(folder);
  if (!is.isDirectory()) throw new AtomError("settings.invalid", `files: ${folder} is not a folder`);
  if (process.getuid && is.uid !== process.getuid()) throw new AtomError("settings.invalid", `files: ${folder} belongs to another user`);
  if ((is.mode & 0o077) !== 0) throw new AtomError("settings.invalid", `files: ${folder} can be opened or written by others than its owner`);
  const sync = () => {
    const at = openSync(folder, "r");
    try {
      fsyncSync(at);
    } finally {
      closeSync(at);
    }
  };
  const paths = new WeakMap<Incoming, string>();
  return {
    begin() {
      const path = join(folder, `${BEGUN}${crypto.randomUUID()}`);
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
      renameSync(paths.get(incoming)!, join(folder, digest));
      sync();
    },
    // A file, itself: what stands in an archive's place and is a link, or anything else, is no archive.
    has(digest) {
      try {
        return lstatSync(join(folder, digest)).isFile();
      } catch {
        return false;
      }
    },
    remove(digest) {
      try {
        unlinkSync(join(folder, digest));
      } catch {
        // Gone already.
      }
      sync();
    },
    body: digest => Bun.file(join(folder, digest)),
    room() {
      const disk = statfsSync(folder);
      return disk.bavail * disk.bsize;
    },
    kept(stale) {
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
    body: digest => archives.get(digest)!,
    room: () => null,
    kept: () => [...archives.keys()],
  };
}

/** G21: the folder the start settings name, or memory for a store in memory. */
export function openFiles(folder: string | null): Files {
  return folder === null ? inMemory() : onDisk(folder);
}

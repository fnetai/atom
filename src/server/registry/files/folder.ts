// G21: where the registry's archives are kept: a folder beside the store, each archive
// under its digest's name; or, for a store in memory, in memory. Nothing here knows of the
// store: which archives there should be is said by the atoms (waiting.ts).

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, statfsSync, unlinkSync, writeSync } from "node:fs";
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
  /** The digests of the archives that are kept, and what was left of uploads that never ended, which goes. */
  kept(): string[];
}

const DIGEST = /^sha256-[0-9a-f]{64}$/;
const BEGUN = "incoming-";

function onDisk(folder: string): Files {
  // G21, ST14: made when Atom starts if it is not there, for its owner alone to open.
  mkdirSync(folder, { recursive: true, mode: 0o700 });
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
    has: digest => existsSync(join(folder, digest)),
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
    kept() {
      const digests: string[] = [];
      for (const name of readdirSync(folder)) {
        if (DIGEST.test(name)) digests.push(name);
        else if (name.startsWith(BEGUN)) unlinkSync(join(folder, name));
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

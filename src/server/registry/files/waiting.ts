// G17, G21: what the store keeps of the archives. Under `uploads`, for each user, which
// archives it sent, for which name, and until when they wait; under `archives`, for each
// digest that is kept, what it holds and how many waiting uploads and versions name it. An
// archive goes when neither names it any more, decided in the transaction that removes it.
// No request about atoms reaches either folder (W14).

import { AtomError, type Atom, type Id, type JsonObject } from "../../../../contract/model";
import type { Kernel, KernelReader, KernelWriter } from "../../../kernel/kernel";
import type { Files, Incoming } from "./folder";

/** G17: a user has at most this many archives waiting or on their way. */
export const WAITING_AT_MOST = 8;
/** G17: an archive waits this long for a version to name it. */
export const WAITING_MS = 60 * 60 * 1000;

const UPLOADS = "registry.uploads";
const ARCHIVE = "registry.archive";

/** One archive a user sent, for one name. */
interface Waiting {
  digest: string;
  /** `@scope/name`. */
  for: string;
  /** When it stops waiting, in milliseconds. */
  until: number;
}

/** What an archive holds, as a version says it (G12). */
export interface Held {
  digest: string;
  size: number;
  count: number;
}

async function folder(kernel: KernelReader, urn: "uploads" | "archives"): Promise<Atom> {
  const found = await kernel.byUrn(urn);
  if (found === null) throw new AtomError("store.failed", `the store has no ${urn}: it was made before the registry kept archives, and the seed was not loaded into it since`);
  return found;
}

async function waitingOf(kernel: KernelReader, user: Id): Promise<{ atom: Atom | null; waiting: Waiting[] }> {
  const atom = await kernel.child((await folder(kernel, "uploads")).id, user);
  return { atom, waiting: atom === null ? [] : (atom.doc.waiting as unknown as Waiting[]) };
}

async function write(kernel: KernelWriter, user: Id, atom: Atom | null, waiting: Waiting[]): Promise<void> {
  const doc = { name: user, type: UPLOADS, waiting: waiting as unknown as JsonObject[] };
  if (atom === null) await kernel.create({ parent_id: (await folder(kernel, "uploads")).id, doc });
  else await kernel.update(atom.id, { doc });
}

/**
 * The digests whose atoms went in a transaction of this store. Their bytes go after it, when
 * it has held: `gone` takes them, in a transaction of its own, each only if no atom names it
 * then. So bytes are never removed by a transaction that is undone, and never under an
 * upload of another Atom that names them again.
 */
const going = new WeakMap<Files, Set<string>>();

/** G21, CL8: the bytes of the archives no atom names any more are removed. After every transaction that may have let one go. */
export async function gone(kernel: Kernel, files: Files, now = Date.now(), uploadMs = 10 * 60_000): Promise<void> {
  const digests = going.get(files);
  if (digests === undefined || digests.size === 0) return;
  going.delete(files);
  if (files.shared) {
    // CL8: race-free 20-minute grace GC outside DB write locks — delete only if unreferenced AND older than `2 * uploadMs`.
    const unreferenced = await kernel.reading(async tx => {
      const archives = await folder(tx, "archives");
      const absent: string[] = [];
      for (const digest of digests) {
        if ((await tx.child(archives.id, digest)) === null) absent.push(digest);
      }
      return absent;
    });
    const cutoff = now - 2 * uploadMs;
    for (const digest of unreferenced) {
      if (files.removeIfOlder) await files.removeIfOlder(digest, cutoff);
      else await files.remove(digest);
    }
    return;
  }
  await kernel.transaction(async tx => {
    const archives = await folder(tx, "archives");
    for (const digest of digests) if ((await tx.child(archives.id, digest)) === null) await files.remove(digest);
  });
}

/** The archive's atom changed by one waiting upload or one version more or fewer; with none left of either, it goes, and its bytes after it (`gone`). */
async function named(kernel: KernelWriter, digest: string, change: { waiting?: number; held?: number }, files?: Files): Promise<void> {
  const archive = await kernel.child((await folder(kernel, "archives")).id, digest);
  if (archive === null) return;
  const waiting = (archive.doc.waiting as number) + (change.waiting ?? 0);
  const held = (archive.doc.held as number) + (change.held ?? 0);
  if (waiting <= 0 && held <= 0) {
    await kernel.remove(archive.id);
    if (files !== undefined) going.set(files, (going.get(files) ?? new Set()).add(digest));
  } else {
    await kernel.update(archive.id, { doc: { ...archive.doc, waiting, held } });
  }
}

/** G17: what of a user's uploads still waits; what does not is forgotten, and its archive with it when nothing else names it. */
async function still(kernel: KernelWriter, files: Files, user: Id, now: number): Promise<{ atom: Atom | null; waiting: Waiting[] }> {
  const { atom, waiting } = await waitingOf(kernel, user);
  const kept = waiting.filter(one => one.until > now);
  if (kept.length !== waiting.length) {
    for (const dropped of waiting) if (dropped.until <= now) await named(kernel, dropped.digest, { waiting: -1 }, files);
    await write(kernel, user, atom, kept);
  }
  return { atom: await kernel.child((await folder(kernel, "uploads")).id, user), waiting: kept };
}

/**
 * G16, G17, G21: an archive that came whole is kept, and waits for a version of that name by
 * that user. `true` when it was waiting so already: its hour then begins again. A ninth
 * takes the place of the one that waited longest.
 */
export async function wait(
  kernel: KernelWriter,
  files: Files,
  user: Id,
  name: string,
  incoming: Incoming,
  held: Held,
  now: number,
  alreadyKept = false,
): Promise<boolean> {
  const { atom, waiting } = await still(kernel, files, user, now);
  const until = now + WAITING_MS;
  const there = waiting.find(one => one.digest === held.digest && one.for === name);
  // Single-node local mode renames inside the transaction; shared/object mode (`CL8`) persists BEFORE `STORE_WRITE_LOCK`.
  if (!alreadyKept) await files.keep(incoming, held.digest);
  const archives = await folder(kernel, "archives");
  const archive = await kernel.child(archives.id, held.digest);
  if (there !== undefined) {
    there.until = until;
    await write(kernel, user, atom, waiting);
    return true;
  }
  if (archive === null) await kernel.create({ parent_id: archives.id, doc: { name: held.digest, type: ARCHIVE, size: held.size, count: held.count, waiting: 1, held: 0 } });
  else await named(kernel, held.digest, { waiting: 1 }, files);
  waiting.push({ digest: held.digest, for: name, until });
  while (waiting.length > WAITING_AT_MOST) {
    const longest = waiting.reduce((a, b) => (b.until < a.until ? b : a));
    waiting.splice(waiting.indexOf(longest), 1);
    await named(kernel, longest.digest, { waiting: -1 }, files);
  }
  await write(kernel, user, atom, waiting);
  return false;
}

/** G17: how many archives of a user wait now. */
export async function waitingCount(kernel: KernelReader, user: Id, now: number): Promise<number> {
  return (await waitingOf(kernel, user)).waiting.filter(one => one.until > now).length;
}

/** G17: the archive a publish names, when the same user sent it for the same name within the hour; else null. */
export async function sent(kernel: KernelReader, user: Id, name: string, digest: string, now: number): Promise<Held | null> {
  if (!(await waitingOf(kernel, user)).waiting.some(one => one.digest === digest && one.for === name && one.until > now)) return null;
  const archive = await kernel.child((await folder(kernel, "archives")).id, digest);
  return archive === null ? null : { digest, size: archive.doc.size as number, count: archive.doc.count as number };
}

/** G21: a version names the archive from now on. */
export async function hold(kernel: KernelWriter, digest: string): Promise<void> {
  await named(kernel, digest, { held: 1 });
}

/** G15, G21: a version names it no more: it was withdrawn. */
export async function release(kernel: KernelWriter, files: Files, digest: string): Promise<void> {
  await named(kernel, digest, { held: -1 }, files);
}

/**
 * When Atom starts: uploads that stopped waiting are forgotten, and what lies in the folder
 * that no atom names goes: the bytes of an upload that was cut off before the store knew it.
 */
export async function tidy(kernel: Kernel, files: Files, now: number, uploadMs: number): Promise<void> {
  const uploads = await kernel.byUrn("uploads");
  const archives = await kernel.byUrn("archives");
  if (uploads === null || archives === null) return;
  const cutoff = now - 2 * uploadMs;
  if (files.shared) {
    // CL8: expire waiting uploads in DB first without holding `STORE_WRITE_LOCK` over storage I/O.
    await kernel.transaction(async tx => {
      let after: string | undefined;
      for (;;) {
        const users = await tx.namesOfChildren(uploads.id, 1000, after);
        for (const user of users) await still(tx, files, user, now);
        if (users.length < 1000) break;
        after = users.at(-1);
      }
    });
    await gone(kernel, files, now, uploadMs);
    // CL8: delete unreferenced shared/object archives ONLY when `LastModified`/`mtime` is older than `2 * UPLOAD_MINUTES` (20 min).
    const listed = files.keptEntries
      ? await files.keptEntries(cutoff)
      : (await files.kept(cutoff)).map(digest => ({ digest, modifiedAt: null }));
    const oldCandidates = listed.filter(e => e.modifiedAt !== null && e.modifiedAt < cutoff);
    if (oldCandidates.length > 0) {
      const unreferenced = await kernel.reading(async tx => {
        const absent: string[] = [];
        for (const entry of oldCandidates) {
          if ((await tx.child(archives.id, entry.digest)) === null) absent.push(entry.digest);
        }
        return absent;
      });
      for (const digest of unreferenced) {
        if (files.removeIfOlder) await files.removeIfOlder(digest, cutoff);
        else await files.remove(digest);
      }
    }
    return;
  }
  await kernel.transaction(async tx => {
    let after: string | undefined;
    for (;;) {
      const users = await tx.namesOfChildren(uploads.id, 1000, after);
      for (const user of users) await still(tx, files, user, now);
      if (users.length < 1000) break;
      after = users.at(-1);
    }
    // What an upload left behind goes when it was begun longer ago than an upload may take, twice over: one begun since may be on its way to another Atom.
    for (const digest of await files.kept(cutoff)) if ((await tx.child(archives.id, digest)) === null) await files.remove(digest);
  });
  await gone(kernel, files, now, uploadMs);
}

// G16 to G19, G21: the files of a version are an archive, named by its digest, sent before
// it. The bytes are written to a file as they come, never held whole; their digest is taken
// and the archive is read (G18) on the way; and only an archive that is what it was sent as,
// and holds what an archive may, is kept, to wait an hour for a version of that name.

import { createGunzip } from "node:zlib";
import { AtomError, type ErrorCode } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { askedBy, type Asker } from "../asker";
import { mayDo, need } from "../changes";
import { answer, failure, STATUS, waitSeconds, type Handler } from "../serve";
import { changedBy, DIGEST, intoOf, namedBy, signedIn, type Archives, type Registry } from "./asked";
import type { Incoming } from "./files/folder";
import { TarReader, type Read } from "./files/tar";
import { gone, wait, WAITING_AT_MOST } from "./files/waiting";
import { refuseBuiltinScope } from "./kept";
import { isBuiltinScope } from "./names";
import { placeOf } from "./places";

/** G8, G16: who may send an archive for a name is who could publish that name: asked before the body is read. */
async function maySend(kernel: KernelReader, asker: Asker, scope: string, name: string): Promise<void> {
  const at = await intoOf(kernel, asker, await placeOf(kernel, scope, name));
  await need(kernel, asker, at.into);
  signedIn(asker);
  await mayDo(kernel, asker, "atom.create", at.into);
}

/** G17: one more upload of this user is on its way; while eight are, a ninth is `files.busy`. */
function begun(archives: Archives, user: string): () => void {
  const now = archives.uploading.get(user) ?? 0;
  if (now >= WAITING_AT_MOST) throw new AtomError("files.busy", "1");
  archives.uploading.set(user, now + 1);
  return () => {
    const left = (archives.uploading.get(user) ?? 1) - 1;
    if (left <= 0) archives.uploading.delete(user);
    else archives.uploading.set(user, left);
  };
}

/**
 * G16, G18, G19: the body, as it comes: written, its SHA-256 taken, and what it unpacks to
 * read as an archive. More than an archive may be long, or unpack to, stops it at once.
 */
async function received(req: Request, archives: Archives, incoming: Incoming): Promise<{ digest: string; size: number; read: Read }> {
  const said = req.headers.get("content-length");
  if (said !== null && Number(said) > archives.limit) throw new AtomError("files.too_large");
  const hasher = new Bun.CryptoHasher("sha256");
  const tar = new TarReader(archives.unpackedLimit);
  const gunzip = createGunzip();
  // What unpacks is read as it comes; what it may not hold stops the reading there.
  const unpacked = (async () => {
    for await (const piece of gunzip) tar.push(piece as Uint8Array);
    return tar.end();
  })();
  unpacked.catch(() => {});
  let size = 0;
  const body = req.body?.getReader();
  // G17: an upload that has not ended in time is closed.
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    void body?.cancel();
  }, archives.uploadMs);
  try {
    for (;;) {
      const next = body === undefined ? { done: true as const, value: undefined } : await body.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > archives.limit) throw new AtomError("files.too_large");
      hasher.update(next.value);
      kept(incoming, next.value);
      // The unpacking keeps step with what is sent: a piece is not taken before the one before it was read.
      const written = new Promise<void>((done, failed) => gunzip.write(next.value, error => (error ? failed(error) : done())));
      await Promise.race([written, unpacked.then(() => {})]);
    }
    if (late) throw new AtomError("files.invalid", "an archive that did not come in time");
    gunzip.end();
    const read = await unpacked;
    // G18: gzip to its last byte. What follows the gzip and begins with a NUL is not read by the unpacker, and so by nobody here.
    if (gunzip.bytesWritten !== size) throw new AtomError("files.invalid", "something after the gzip that is no gzip");
    return { digest: `sha256-${hasher.digest("hex")}`, size, read };
  } catch (error) {
    await body?.cancel().catch(() => {});
    gunzip.destroy();
    if (error instanceof AtomError) throw error;
    // What is not gzip, or gzip that is cut off.
    throw new AtomError("files.invalid", "an archive that is not gzip");
  } finally {
    clearTimeout(timer);
  }
}

/** G21: a piece is written; a disk that is full says so by its name, and any other fault of the disk is Atom's own, not the archive's. */
function kept(incoming: Incoming, piece: Uint8Array): void {
  try {
    incoming.write(piece);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOSPC" || code === "EDQUOT") throw new AtomError("files.no_space", "the disk of the archives is full", error);
    throw new AtomError("store.failed", "an archive could not be written", error);
  }
}

/** G19: an answer to an upload that is given before its body was read to the end closes the connection. */
function refused(error: unknown): Response {
  // A fault of Atom's own goes on to be logged; that the disk runs short is an answer, as any refusal is.
  if (!(error instanceof AtomError) || ((STATUS[error.code] ?? 500) >= 500 && error.code !== "files.no_space")) throw error;
  // A8: a session that ended or is unknown is answered where its cookie is cleared.
  if (error.code === "session.ended" || error.code === "session.unknown") throw error;
  const closing = { Connection: "close" };
  if (error.code === "permission.denied") return failure(error.code, closing, { permission: error.about! });
  if (error.code === "files.busy") {
    const wait = waitSeconds(error.about);
    return failure("files.busy", { ...closing, "Retry-After": String(wait) }, { wait });
  }
  return failure(error.code as ErrorCode, closing);
}

/** `PUT /api/v1/registry/@scope/name/files/sha256-<hex>`: the archive, as it is: `201` or `200` with `{ digest, size, count }`. */
export function upload(at: Registry): Handler {
  return async (req, params) => {
    const { kernel, archives } = at;
    let ended: (() => void) | null = null;
    let incoming: Incoming | null = null;
    try {
      const asker = await changedBy(at, req);
      const { scope, name } = namedBy(params);
      const digest = params.digest!;
      if (!DIGEST.test(digest)) throw new AtomError("input.invalid", "a digest: sha256-<64 hex, lower case>");
      if (isBuiltinScope(scope)) {
        signedIn(asker);
        refuseBuiltinScope(scope);
      }
      await kernel.reading(tx => maySend(tx, asker, scope, name));
      // G17, G21: whether it may come now.
      ended = begun(archives, asker.user);
      const room = archives.files.room();
      if (room !== null && room < archives.free) throw new AtomError("files.no_space");
      incoming = archives.files.begin();
      const got = await received(req, archives, incoming);
      if (got.digest !== digest) throw new AtomError("files.invalid", "an archive that is not the digest it was sent under");
      incoming.finish();
      const kept = incoming;
      // CL8: in shared/object storage mode, upload immutable content-addressed bytes BEFORE taking `STORE_WRITE_LOCK`.
      const preKept = archives.files.shared === true;
      if (preKept) {
        try {
          await archives.files.keep(kept, digest);
        } catch (error) {
          if (error instanceof AtomError) throw error;
          throw new AtomError("store.failed", "an archive could not be written");
        }
      }
      const again = await kernel.transaction(async tx => {
        // Who may is asked again, in the transaction that keeps it: the body took its time.
        await maySend(tx, asker, scope, name);
        return await wait(tx, archives.files, asker.user, `${scope}/${name}`, kept, { digest, size: got.size, count: got.read.count }, archives.now(), preKept);
      }, askedBy(asker));
      // An archive this one took the place of, or one that waited no more, goes once the transaction has held.
      await gone(kernel, archives.files, archives.now(), archives.uploadMs);
      return answer({ digest, size: got.size, count: got.read.count }, again ? 200 : 201);
    } catch (error) {
      return refused(error);
    } finally {
      incoming?.drop();
      ended?.();
    }
  };
}

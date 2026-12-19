// Passwords (A11 to A13): hashed with argon2id from their HMAC with the key of the installation.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { keyed, newToken } from "../secrets";
import { folderOf, PASSWORD } from "./folders";

/** A11: argon2id with 64 MiB of memory and two passes, Bun's own settings, named so a hash made otherwise is seen. */
export const HASHING = { algorithm: "argon2id", memoryCost: 65536, timeCost: 2 } as const;

const HASHED_SO = `$argon2id$v=19$m=${HASHING.memoryCost},t=${HASHING.timeCost},p=1$`;

/** A13: what a sign-in that has no password to check checks, so that it takes as long as one that has. Made when the server starts. */
let nothing: Promise<string> | null = null;

export function nothingToCheck(): Promise<string> {
  nothing ??= Bun.password.hash(newToken(), HASHING);
  return nothing;
}

/** A12: at least 10 characters and at most 1,024 bytes; nothing else is asked of it. */
export function checkPassword(password: unknown): string {
  if (typeof password !== "string" || [...password].length < 10 || Buffer.byteLength(password) > 1024) {
    throw new AtomError("password.invalid", "at least 10 characters and at most 1,024 bytes");
  }
  return password;
}

/** A11: the hash of a password; made before the transaction that keeps it, as hashing waits. */
export function hashOf(key: Uint8Array, password: string): Promise<string> {
  return Bun.password.hash(keyed(key, "password", password), HASHING);
}

/** A11: keeps a user's password, made or made again. Returns the timestamp written. */
export async function keepPassword(kernel: KernelWriter, user: Id, hash: string): Promise<string> {
  const folder = await folderOf(kernel, "sign-in", user, true);
  const at = new Date().toISOString();
  const doc: JsonObject = { name: "password", type: PASSWORD, hash, at };
  const there = await kernel.child(folder.id, "password");
  if (there === null) await kernel.create({ parent_id: folder.id, doc });
  else await kernel.update(there.id, { doc });
  return at;
}

/** OW9: removes a user's password when recovery sets a passkey instead. */
export async function removePassword(kernel: KernelWriter, user: Id): Promise<boolean> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  const password = folder === null ? null : await kernel.child(folder.id, "password");
  if (password === null || password.type !== PASSWORD) return false;
  await kernel.remove(password.id);
  return true;
}

/** The password atom of a user, or null. */
export async function passwordAtomOf(kernel: KernelReader, user: Id): Promise<Atom | null> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  const password = folder === null ? null : await kernel.child(folder.id, "password");
  return password !== null && password.type === PASSWORD && typeof password.doc.hash === "string" ? password : null;
}

/** The hash of a user's password, or null. */
export async function passwordOf(kernel: KernelReader, user: Id): Promise<string | null> {
  const password = await passwordAtomOf(kernel, user);
  return password === null ? null : String(password.doc.hash);
}

/**
 * A13: whether the password is the one kept. The password function runs once whatever the
 * case: a user that is not there, switched off, or without a password is checked against
 * nothing, and is refused all the same.
 */
export async function passwordHolds(key: Uint8Array, hash: string | null, password: string): Promise<boolean> {
  // A hash that cannot be read, as of a store that was damaged, is no password that holds.
  const held = await Bun.password.verify(keyed(key, "password", password), hash ?? (await nothingToCheck())).catch(() => false);
  return held && hash !== null;
}

/** A11: a hash made with other settings is made again at the next sign-in that succeeds. */
export function madeOtherwise(hash: string): boolean {
  return !hash.startsWith(HASHED_SO);
}

// The key of the installation (A37) and what a store knows of it (A45). The key is never
// in the store; the store keeps its fingerprint, so that a store opened with another key is
// found out before anything is sealed or read with it. The kernel opened alone never reads
// the key.

import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { AtomError, type Id } from "../../contract/model";
import type { KernelReader, KernelWriter } from "../kernel/kernel";
import { macKeychain, type KeychainStore } from "./keychain";
import type { StartSettings } from "./settings";

/** The fixed text whose HMAC with the key is the fingerprint. Changing it would make every key not match. */
export const FINGERPRINT_TEXT = "atom: the key of the installation";

/** A45: the folders whose content depends on the key. While they are empty, nothing is sealed with it. */
const SEALED_IN = ["sign-in", "idps", "vault"] as const;

/** A45, VT2: what a replaced key makes gone: ways to sign in, vault versions, and the field of a provider sealed with it (A36). */
// A45: the recovery codes of an app go with it: they are the second step of an app that is gone.
const GONE_WITH_THE_KEY = ["atom.user.password", "atom.user.totp", "atom.user.recovery", "vault.version"] as const;
const PROVIDER = "atom.idp";
const PROVIDER_SECRET = "client_secret";

export function fingerprintOf(key: Uint8Array): string {
  return createHmac("sha256", key).update(FINGERPRINT_TEXT).digest("hex");
}

/** How the key of a start was had: for the log, never the key itself. */
export type KeyFrom = "environment" | "file" | "keychain" | "made" | "memory";

export interface KeyOfStore {
  key: Buffer;
  from: KeyFrom;
  /** A45: the store had no fingerprint, or another one, and has this key's now. */
  fingerprinted: boolean;
  /** A45: how many ways to sign in and secrets of providers a replaced key made gone. */
  forgotten: number;
}

/**
 * A45. The key of the installation for the store `kernel` has open. The store keeps the
 * key's fingerprint: a store without one gets it now; a key is made only for a store that
 * has none and holds nothing sealed. A key that cannot be found or does not match stops
 * Atom from starting with `store.key`, unless the settings say it was replaced on purpose.
 */
export async function keyOfStore(kernel: KernelWriter, settings: StartSettings, keychain?: KeychainStore): Promise<KeyOfStore> {
  const store = keychain ?? (settings.keychain !== null ? macKeychain() : undefined);
  const found = findKey(settings, store);
  const kept = await kernel.keyFingerprint();

  if (found !== null && kept !== null && same(kept, fingerprintOf(found.key))) {
    // Nothing was replaced, whatever was said: nothing is forgotten.
    return { key: found.key, from: found.from, fingerprinted: false, forgotten: 0 };
  }

  if (kept === null && found !== null) {
    // A45: a store without a fingerprint gets the one of the key found. A replacement said
    // (`none`, left behind from another store) has nothing to replace here.
    await kernel.setKeyFingerprint(fingerprintOf(found.key));
    return { key: found.key, from: found.from, fingerprinted: true, forgotten: 0 };
  }

  if (settings.keyReplaced !== null) {
    // For this store only: a value said for another store, or left behind, replaces nothing.
    if (settings.keyReplaced !== replacing(kept)) {
      throw new AtomError("store.key", `AVIOOS_KEY_REPLACED=${settings.keyReplaced} is not said for this store, whose fingerprint begins ${replacing(kept)}`);
    }
    const had = found ?? makeKey(settings, store);
    let forgotten = 0;
    await kernel.transaction(async tx => {
      forgotten = await forget(tx);
      await tx.setKeyFingerprint(fingerprintOf(had.key));
    });
    return { key: had.key, from: had.from, fingerprinted: true, forgotten };
  }

  if (kept === null) {
    if (!(await holdsSealed(kernel))) {
      const made = makeKey(settings, store);
      await kernel.setKeyFingerprint(fingerprintOf(made.key));
      return { key: made.key, from: made.from, fingerprinted: true, forgotten: 0 };
    }
    throw new AtomError("store.key", `the store holds what was sealed with a key, has no fingerprint of it, and no key was found${where(settings)}${toReplace(kept)}`);
  }

  if (found === null) throw new AtomError("store.key", `no key was found for this store${where(settings)}${toReplace(kept)}`);
  const source = found.from === "environment" ? "in AVIOOS_KEY" : found.from === "keychain" ? `in keychain (${settings.keychain})` : `in ${settings.keyFile}`;
  throw new AtomError("store.key", `the key ${source} is not the key of this store${toReplace(kept)}`);
}

/** A45, DI2: what AVIOOS_KEY_REPLACED has to say for this store: the beginning of its fingerprint, or `none`. */
export function replacing(kept: string | null): string {
  return kept === null ? "none" : kept.slice(0, 16);
}

function toReplace(kept: string | null): string {
  return `; a key replaced on purpose is said with AVIOOS_KEY_REPLACED=${replacing(kept)}, and what was sealed with the old one is gone`;
}

/** A37, DI3: the key from the environment, keychain, or its file; null when there is none. */
export function findKey(settings: StartSettings, keychain?: KeychainStore): { key: Buffer; from: KeyFrom } | null {
  if (settings.key !== null) return { key: fromHex(settings.key, "AVIOOS_KEY"), from: "environment" };
  if (settings.keychain !== null) {
    const store = keychain ?? macKeychain();
    const hex = store.get(settings.keychain);
    if (hex === null) return null;
    return { key: fromHex(hex, `keychain:${settings.keychain}`), from: "keychain" };
  }
  if (settings.keyFile === null) return null;

  let handle: number;
  try {
    handle = openSync(settings.keyFile, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw new AtomError("store.key", `${settings.keyFile} cannot be read`, error);
  }
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile()) throw new AtomError("store.key", `${settings.keyFile} is not a file`);
    const maxBytes = 64 * 1024;
    if (stat.size > maxBytes) throw new AtomError("store.key", `${settings.keyFile} exceeds ${maxBytes} bytes`);
    // A37, CL16: owned by this user with `(mode & 0o077) === 0`, OR (when non-root) owned by UID 0
    // with `(mode & 0o037) === 0 && (mode & 0o040) !== 0` and matching service GID / supplementary group.
    const euid = process.geteuid ? process.geteuid() : process.getuid ? process.getuid() : null;
    if (euid !== null) {
      if (stat.uid === euid) {
        if ((stat.mode & 0o077) !== 0) throw new AtomError("store.key", `${settings.keyFile} can be read or written by others than its owner`);
      } else if (euid !== 0 && stat.uid === 0) {
        const egid = process.getegid ? process.getegid() : null;
        const groups = process.getgroups ? process.getgroups() : [];
        const gidOk = (egid !== null && stat.gid === egid) || groups.includes(stat.gid);
        if (!gidOk || (stat.mode & 0o037) !== 0 || (stat.mode & 0o040) === 0) {
          throw new AtomError("store.key", `${settings.keyFile} has unsafe permissions or group ownership`);
        }
      } else {
        throw new AtomError("store.key", `${settings.keyFile} belongs to another user`);
      }
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    for (;;) {
      const n = readSync(handle, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw new AtomError("store.key", `${settings.keyFile} exceeds ${maxBytes} bytes`);
    }
    return { key: fromHex(buf.subarray(0, total).toString("utf8").trim(), settings.keyFile), from: "file" };
  } finally {
    closeSync(handle);
  }
}

/** A37, DI3: 32 bytes from the system's generator, written to keychain or key file; for a store in memory, kept in memory only. */
function makeKey(settings: StartSettings, keychain?: KeychainStore): { key: Buffer; from: KeyFrom } {
  const key = randomBytes(32);
  if (settings.keychain !== null) {
    const store = keychain ?? macKeychain();
    const added = store.add(settings.keychain, key.toString("hex"));
    if (!added) {
      const there = findKey(settings, store);
      if (there !== null) return there;
      throw new AtomError("store.key", `keychain:${settings.keychain} cannot be written`);
    }
    return { key, from: "made" };
  }
  if (settings.keyFile === null) return { key, from: "memory" };

  try {
    mkdirSync(dirname(settings.keyFile), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new AtomError("store.key", `the folder of ${settings.keyFile} cannot be made`, error);
  }
  let handle: number;
  try {
    // Made, never replaced: two starts at once write one key, and the second finds it.
    handle = openSync(settings.keyFile, "wx", 0o600);
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") {
      const there = findKey(settings);
      if (there !== null) return there;
    }
    throw new AtomError("store.key", `${settings.keyFile} cannot be written`, error);
  }
  try {
    writeSync(handle, `${key.toString("hex")}\n`);
    fsyncSync(handle);
  } catch (error) {
    throw new AtomError("store.key", `${settings.keyFile} cannot be written`, error);
  } finally {
    closeSync(handle);
  }
  syncFolder(dirname(settings.keyFile));
  return { key, from: "made" };
}

/** The name of a new file is in its folder only once the folder is written. */
function syncFolder(folder: string): void {
  let handle: number | null = null;
  try {
    handle = openSync(folder, "r");
    fsyncSync(handle);
  } catch {
    // Not every system lets a folder be synced; the key is written all the same.
  } finally {
    if (handle !== null) closeSync(handle);
  }
}

/** A45: whether anything in the store depends on the key: a way to sign in, a provider, or a vault secret. */
export async function holdsSealed(kernel: KernelReader): Promise<boolean> {
  for (const urn of SEALED_IN) {
    const folder = await kernel.byUrn(urn);
    if (folder !== null && (await kernel.children(folder.id, { limit: 1 })).atoms.length > 0) return true;
  }
  return false;
}

/**
 * A45: with a replaced key, the passwords and the secrets of authenticator apps are gone,
 * and so are the client secrets of providers; the providers stay, without one.
 */
async function forget(kernel: KernelWriter): Promise<number> {
  const gone: Id[] = [];
  const providers: Id[] = [];
  for (const urn of SEALED_IN) {
    const folder = await kernel.byUrn(urn);
    if (folder === null) continue;
    let after: string | undefined;
    do {
      const page = await kernel.subtree(folder.id, { limit: 1000, after });
      for (const atom of page.atoms) {
        if ((GONE_WITH_THE_KEY as readonly string[]).includes(atom.type)) gone.push(atom.id);
        else if (atom.type === PROVIDER && PROVIDER_SECRET in atom.doc) providers.push(atom.id);
      }
      after = page.next ?? undefined;
    } while (after !== undefined);
  }

  let forgotten = 0;
  for (const id of gone) {
    // One may lie below another that went already.
    if ((await kernel.get(id)) === null) continue;
    await kernel.remove(id);
    forgotten++;
  }
  for (const id of providers) {
    const provider = await kernel.get(id);
    if (provider === null) continue;
    const { [PROVIDER_SECRET]: _, ...doc } = provider.doc;
    await kernel.update(id, { doc });
    forgotten++;
  }
  // SM11, A45: clear stored meaning config & endpoint when the installation key is replaced so
  // a copied store with a new key never silently sends to a previously configured outside service.
  await kernel.vecSetModel(null, {
    endpoint: null,
    auditEntry: { at: new Date().toISOString(), by: "", action: "key_replaced" },
  });
  return forgotten;
}

function fromHex(text: string, from: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(text)) throw new AtomError("store.key", `${from} is not a key: 64 hex digits`);
  return Buffer.from(text, "hex");
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function where(settings: StartSettings): string {
  if (settings.keychain !== null) return ` (AVIOOS_KEY, or keychain:${settings.keychain})`;
  return settings.keyFile === null ? " (AVIOOS_KEY)" : ` (AVIOOS_KEY, or ${settings.keyFile})`;
}

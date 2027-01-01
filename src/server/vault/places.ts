// VT1, VT2, VT3, VT5, VT6, VT7, VT8, VT13: the vault's places, types, permissions and bounds.

import { AtomError, type Atom } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";

export const VAULT = "vault";
export const VAULT_SECRET = "vault.secret";
export const VAULT_VERSION = "vault.version";
export const VAULT_READ = "vault.read";
export const VAULT_WRITE = "vault.write";
export const VAULT_KIND = "text";

/** VT1: a secret's name under `vault`. */
export const SECRET_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
/** VT1, SM11: prefix reserved for internal Search by meaning embedding keys (cannot be created, updated, bound, deleted, or revealed via Vault routes). */
export const RESERVED_SECRET_PREFIX = "meaning.embed_key.";
export const isReservedSecretName = (name: string): boolean => name.startsWith(RESERVED_SECRET_PREFIX);
/** VT5, VT6: a secret name declared by a flow (`doc.secrets`, Flownet's form). */
export const DECLARED_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** VT1: plain-text description limit in Unicode code points. */
export const DESCRIPTION_MAX_CHARS = 200;
/** VT2: secret value byte limit in UTF-8. */
export const VALUE_MAX_BYTES = 32 * 1024;
/** VT2: maximum versions kept per secret. */
export const VERSIONS_AT_MOST = 10;
/** VT5: maximum secret bindings per version. */
export const BINDINGS_AT_MOST = 64;
/** VT6: maximum secret reads per leg. */
export const READS_AT_MOST = 64;
/** VT7: minimum interval between recorded reads on one binding, in milliseconds. */
export const READ_RECORD_MS = 60_000;
/** VT8: minimum code-point length of a secret value for leak detection. */
export const LEAK_MIN_CHARS = 8;

/**
 * VT5, H2, AS3: name of a version's `run.secrets` folder under `run.entry`.
 * Prefixed with `secrets:` so it never collides with AS3's `run.roles` atom (named `<version>`).
 */
export const SECRETS_PREFIX = "secrets:";
export const secretsFolderName = (version: string): string => `${SECRETS_PREFIX}${version}`;

/** VT1, VT13: the vault root atom when the store's seed has created it; else null. */
export async function vaultOf(kernel: KernelReader): Promise<Atom | null> {
  const folder = await kernel.byUrn(VAULT);
  return folder !== null && folder.type === VAULT ? folder : null;
}

/** VT13: the vault root, or `500 store.failed` on a store started before the vault existed. */
export async function requireVault(kernel: KernelReader): Promise<Atom> {
  const folder = await vaultOf(kernel);
  if (folder === null) {
    throw new AtomError("store.failed", "the store has no vault: it was made before the vault was, and the seed was not loaded into it since");
  }
  return folder;
}

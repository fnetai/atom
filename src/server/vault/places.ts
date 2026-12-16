// VT1, VT2, VT3, VT5, VT6, VT7, VT8, VT13: the vault's places, types, permissions and bounds.

import { AtomError, type Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";

export const VAULT = "vault";
export const VAULT_SECRET = "vault.secret";
export const VAULT_VERSION = "vault.version";
export const VAULT_READ = "vault.read";
export const VAULT_WRITE = "vault.write";
export const VAULT_KIND = "text";

/** VT1: a secret's name under `vault`. */
export const SECRET_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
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
export function vaultOf(kernel: Kernel): Atom | null {
  const folder = kernel.byUrn(VAULT);
  return folder !== null && folder.type === VAULT ? folder : null;
}

/** VT13: the vault root, or `500 store.failed` on a store started before the vault existed. */
export function requireVault(kernel: Kernel): Atom {
  const folder = vaultOf(kernel);
  if (folder === null) {
    throw new AtomError("store.failed", "the store has no vault: it was made before the vault was, and the seed was not loaded into it since");
  }
  return folder;
}

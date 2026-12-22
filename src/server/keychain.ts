// DI3: macOS login keychain storage for profile keys (service `avioos`, account `<profile>`).
// Keys are handed to `/usr/bin/security -i` strictly on stdin — never in argv.

import { isAbsolute } from "node:path";
import { AtomError } from "../../contract/model";
import { spawnSync } from "../process/spawn";

/** DI3: keychain service name shared across all avioos profiles. */
export const KEYCHAIN_SERVICE = "avioos";

/** DI3: valid profile / keychain account name. */
export const PROFILE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;

/** Exit code returned by `/usr/bin/security` when an item is not found (`errSecItemNotFound`). */
export const SECURITY_NOT_FOUND = 44;
/** Exit code returned by `/usr/bin/security` when an item already exists (`errSecDuplicateItem`). */
export const SECURITY_DUPLICATE = 45;

export interface KeychainStore {
  /** Reads the 64-hex key for `account`, or `null` when not found (exit 44). */
  get(account: string): string | null;
  /** Stores a 64-hex key for `account` if absent. Returns `true` if created, `false` if already present (exit 45). */
  add(account: string, hexKey: string): boolean;
  /** Removes the key for `account`. Returns `true` if removed, `false` if not present (exit 44). */
  remove(account: string): boolean;
}

export interface SecuritySpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SecurityRunner = (args: string[], stdin?: string) => SecuritySpawnResult;

function defaultSecurityRunner(args: string[], stdin?: string): SecuritySpawnResult {
  try {
    const ran = spawnSync(["/usr/bin/security", ...args], {
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: ran.exitCode,
      stdout: ran.stdout.toString(),
      stderr: ran.stderr.toString(),
    };
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

function validateKeychainPath(keychainPath: string): void {
  if (!isAbsolute(keychainPath) || keychainPath.startsWith("-") || /[\0\r\n"'\\]/.test(keychainPath)) {
    throw new AtomError("store.key", "invalid keychain path");
  }
}

/**
 * DI3: creates a macOS keychain adapter backed by `/usr/bin/security`.
 * An injectable `runner` lets tests verify stdin/argv hygiene and exit codes without touching the user's real keychain.
 */
export function macKeychain(runner: SecurityRunner = defaultSecurityRunner, keychainPath?: string): KeychainStore {
  if (keychainPath !== undefined) validateKeychainPath(keychainPath);
  const checkAccount = (account: string): void => {
    if (!PROFILE_NAME_RE.test(account)) throw new AtomError("store.key", `invalid keychain account ${JSON.stringify(account)}`);
  };
  const suffix = keychainPath === undefined ? [] : [keychainPath];
  const quotedPath = keychainPath === undefined ? "" : ` "${keychainPath}"`;

  return {
    get(account: string): string | null {
      checkAccount(account);
      const res = runner(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", ...suffix]);
      if (res.exitCode === SECURITY_NOT_FOUND) return null;
      if (res.exitCode !== 0) throw new AtomError("store.key", `keychain read failed for ${account} (exit ${res.exitCode})`);
      return res.stdout.trim();
    },

    add(account: string, hexKey: string): boolean {
      checkAccount(account);
      if (!KEY_HEX_RE.test(hexKey)) throw new AtomError("store.key", "keychain key must be 64 hex digits");
      // DI3: pass the key strictly over stdin to `security -i`, never in process argv.
      const res = runner(["-i"], `add-generic-password -s ${KEYCHAIN_SERVICE} -a ${account} -w ${hexKey}${quotedPath}\n`);
      if (res.exitCode === 0) return true;
      if (res.exitCode === SECURITY_DUPLICATE) return false;
      throw new AtomError("store.key", `keychain write failed for ${account} (exit ${res.exitCode})`);
    },

    remove(account: string): boolean {
      checkAccount(account);
      const res = runner(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, ...suffix]);
      if (res.exitCode === 0) return true;
      if (res.exitCode === SECURITY_NOT_FOUND) return false;
      throw new AtomError("store.key", `keychain delete failed for ${account} (exit ${res.exitCode})`);
    },
  };
}

/** In-memory KeychainStore for unit tests that must never touch the host's login keychain. */
export function memoryKeychain(initial: Record<string, string> = {}): KeychainStore & { items: Map<string, string> } {
  const items = new Map<string, string>(Object.entries(initial));
  return {
    items,
    get(account: string): string | null {
      return items.get(account) ?? null;
    },
    add(account: string, hexKey: string): boolean {
      if (items.has(account)) return false;
      items.set(account, hexKey);
      return true;
    },
    remove(account: string): boolean {
      return items.delete(account);
    },
  };
}

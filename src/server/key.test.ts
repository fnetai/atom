// A37, A45: the key of the installation, and what a store knows of it.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import { fingerprintOf, keyOfStore, replacing } from "./key";
import { readSettings, type StartSettings } from "./settings";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { asModel } from "../kernel/kernel";
import { SEED } from "./start";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "atom-key-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

let stores = 0;
/** A store of its own in the folder, with its key file in a config folder of its own. */
function place(env: Record<string, string> = {}): StartSettings {
  stores++;
  return readSettings({ ATOM_STORE: join(folder, `store-${stores}.db`), XDG_CONFIG_HOME: join(folder, `config-${stores}`), ...env });
}

async function seeded(settings: StartSettings): Promise<Kernel> {
  const kernel = Kernel.open(settings.store);
  await loadSnapshot(asModel(kernel), await readSnapshot(SEED));
  return kernel;
}

/** A way to sign in, as the sign-in of a later step will keep it: under `sign-in`. */
function addWay(kernel: Kernel, type: string, name: string): string {
  return kernel.create({ parent_id: kernel.byUrn("sign-in")!.id, doc: { name, type } }).id;
}

function refusedBy(work: () => unknown): AtomError {
  try {
    work();
  } catch (error) {
    if (error instanceof AtomError) return error;
    throw error;
  }
  throw new Error("it was not refused");
}

describe("server: the key of the installation", () => {
  test("A37 A45 a store without a fingerprint that holds nothing sealed gets a key, written where only its owner can read it", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    const had = keyOfStore(kernel, settings);
    expect(had.from).toBe("made");
    expect(had.key.length).toBe(32);
    expect(kernel.keyFingerprint()).toBe(fingerprintOf(had.key));
    expect(statSync(settings.keyFile!).mode & 0o777).toBe(0o600);
    expect(statSync(join(settings.keyFile!, "..")).mode & 0o777).toBe(0o700);
    expect(readFileSync(settings.keyFile!, "utf8")).toBe(`${had.key.toString("hex")}\n`);

    // The next start finds it, and the store knows it.
    const again = keyOfStore(kernel, settings);
    expect(again.from).toBe("file");
    expect(again.key.equals(had.key)).toBe(true);
    expect(again.fingerprinted).toBe(false);
    kernel.close();
  });

  test("A37 a key from ATOM_KEY, and a store in memory has its key in memory only", async () => {
    const key = "0f".repeat(32);
    const settings = place({ ATOM_KEY: key });
    const kernel = await seeded(settings);
    const had = keyOfStore(kernel, settings);
    expect(had.from).toBe("environment");
    expect(had.key.toString("hex")).toBe(key);
    expect(existsSync(settings.keyFile!)).toBe(false);
    kernel.close();

    const memory = readSettings({ ATOM_STORE: ":memory:" });
    const inMemory = Kernel.open(":memory:");
    expect(keyOfStore(inMemory, memory).from).toBe("memory");
    expect(inMemory.keyFingerprint()).not.toBeNull();
    inMemory.close();
  });

  test("A45 a key that does not match the store, or that cannot be found, stops Atom with store.key", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    keyOfStore(kernel, settings);
    const fingerprint = kernel.keyFingerprint();

    expect(refusedBy(() => keyOfStore(kernel, { ...settings, key: "11".repeat(32) })).code).toBe("store.key");
    rmSync(settings.keyFile!);
    expect(refusedBy(() => keyOfStore(kernel, settings)).code).toBe("store.key");
    // Refusing changes nothing in the store, and makes no key.
    expect(kernel.keyFingerprint()).toBe(fingerprint);
    expect(existsSync(settings.keyFile!)).toBe(false);
    kernel.close();
  });

  test("A45 a store without a fingerprint gets the one of the key found; one that holds a way to sign in and no key found is refused", async () => {
    const found = place({ ATOM_KEY: "22".repeat(32) });
    const withWay = await seeded(found);
    addWay(withWay, "atom.user.password", "a-password");
    const had = keyOfStore(withWay, found);
    expect(had.fingerprinted).toBe(true);
    expect(withWay.keyFingerprint()).toBe(fingerprintOf(Buffer.from("22".repeat(32), "hex")));
    withWay.close();

    // Said `none`, left behind from another store, it replaces nothing where a key is found.
    const leftOver = place({ ATOM_KEY: "23".repeat(32), ATOM_KEY_REPLACED: "none" });
    const keyed = await seeded(leftOver);
    const kept = addWay(keyed, "atom.user.password", "a-password");
    expect(keyOfStore(keyed, leftOver).forgotten).toBe(0);
    expect(keyed.get(kept)).not.toBeNull();
    expect(keyed.keyFingerprint()).toBe(fingerprintOf(Buffer.from("23".repeat(32), "hex")));
    keyed.close();

    const none = place();
    const sealed = await seeded(none);
    addWay(sealed, "atom.user.password", "a-password");
    expect(refusedBy(() => keyOfStore(sealed, none)).code).toBe("store.key");
    expect(sealed.keyFingerprint()).toBeNull();
    expect(existsSync(none.keyFile!)).toBe(false);
    sealed.close();
  });

  test("A45 a key replaced on purpose makes the passwords, the second steps with their recovery codes and the secrets of providers gone, and the store gets its fingerprint", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    keyOfStore(kernel, settings);

    const password = addWay(kernel, "atom.user.password", "a-password");
    const totp = addWay(kernel, "atom.user.totp", "an-app");
    const recovery = addWay(kernel, "atom.user.recovery", "its-recovery-codes");
    const passkey = addWay(kernel, "atom.user.passkey", "a-passkey");
    const idps = kernel.byUrn("idps")!;
    const provider = kernel.create({ parent_id: idps.id, doc: { name: "a-provider", type: "atom.idp", client_id: "the-client", client_secret: "sealed" } }).id;

    const replacement = "33".repeat(32);
    const before = kernel.keyFingerprint();
    // Said for another store, nothing is replaced, and nothing is forgotten.
    expect(refusedBy(() => keyOfStore(kernel, { ...settings, key: replacement, keyReplaced: "0123456789abcdef" })).code).toBe("store.key");
    expect(refusedBy(() => keyOfStore(kernel, { ...settings, key: replacement, keyReplaced: "none" })).code).toBe("store.key");
    expect(kernel.get(password)).not.toBeNull();
    expect(kernel.keyFingerprint()).toBe(before);

    const replaced = { ...settings, key: replacement, keyReplaced: replacing(before) };
    const had = keyOfStore(kernel, replaced);
    expect(had.forgotten).toBe(4);
    expect(kernel.keyFingerprint()).toBe(fingerprintOf(Buffer.from(replacement, "hex")));
    expect(kernel.get(password)).toBeNull();
    expect(kernel.get(totp)).toBeNull();
    expect(kernel.get(recovery)).toBeNull();
    // A passkey is not sealed with the key: it stays, as does the provider, without its secret.
    expect(kernel.get(passkey)).not.toBeNull();
    expect(kernel.get(provider)!.doc).toEqual({ name: "a-provider", type: "atom.idp", client_id: "the-client" });

    // Said again with the key that now matches, nothing is replaced and nothing is forgotten.
    const later = addWay(kernel, "atom.user.password", "a-later-password");
    expect(keyOfStore(kernel, replaced).forgotten).toBe(0);
    expect(kernel.get(later)).not.toBeNull();

    // Left behind and the key lost again, it is said for a store that is no longer there.
    expect(refusedBy(() => keyOfStore(kernel, { ...replaced, key: null })).code).toBe("store.key");
    expect(kernel.get(later)).not.toBeNull();
    kernel.close();
  });

  test("A45 a key replaced on purpose when none is found is made, and only then", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    const first = keyOfStore(kernel, settings);
    const password = addWay(kernel, "atom.user.password", "a-password");
    rmSync(settings.keyFile!);

    const refusal = refusedBy(() => keyOfStore(kernel, settings));
    expect(refusal.message).toContain(`ATOM_KEY_REPLACED=${replacing(kernel.keyFingerprint())}`);
    expect(existsSync(settings.keyFile!)).toBe(false);

    const had = keyOfStore(kernel, { ...settings, keyReplaced: replacing(kernel.keyFingerprint()) });
    expect(had.from).toBe("made");
    expect(had.key.equals(first.key)).toBe(false);
    expect(kernel.keyFingerprint()).toBe(fingerprintOf(had.key));
    expect(kernel.get(password)).toBeNull();
    kernel.close();
  });

  test("A45 a provider is something sealed: a store that holds one gets no key made for it", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    kernel.create({ parent_id: kernel.byUrn("idps")!.id, doc: { name: "a-provider", type: "atom.idp" } });
    expect(refusedBy(() => keyOfStore(kernel, settings)).code).toBe("store.key");
    expect(existsSync(settings.keyFile!)).toBe(false);
    kernel.close();
  });

  test("A37 a key file others can read, or that is not a key, is refused", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    keyOfStore(kernel, settings);
    chmodSync(settings.keyFile!, 0o640);
    expect(refusedBy(() => keyOfStore(kernel, settings)).code).toBe("store.key");
    chmodSync(settings.keyFile!, 0o600);
    writeFileSync(settings.keyFile!, "not a key\n");
    expect(refusedBy(() => keyOfStore(kernel, settings)).code).toBe("store.key");
    expect(refusedBy(() => keyOfStore(kernel, { ...settings, key: "short" })).code).toBe("store.key");
    kernel.close();

    // Not a key also where any key would have been taken: a store without a fingerprint.
    const fresh = place({ ATOM_KEY: "ab".repeat(31) + "zz" });
    const unkeyed = await seeded(fresh);
    expect(refusedBy(() => keyOfStore(unkeyed, fresh)).code).toBe("store.key");
    expect(unkeyed.keyFingerprint()).toBeNull();
    unkeyed.close();
  });
});

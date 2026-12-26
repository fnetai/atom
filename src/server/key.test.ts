// A37, A45: the key of the installation, and what a store knows of it.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import { fingerprintOf, keyOfStore, replacing } from "./key";
import { KEYCHAIN_SERVICE, macKeychain, memoryKeychain, SECURITY_DUPLICATE, SECURITY_NOT_FOUND } from "./keychain";
import { type StartSettings } from "./settings";
import { testSettings } from "./testing/settings";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { asModel } from "../kernel/kernel";
import { SEED } from "./start";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "atom-key-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

let stores = 0;
/** A store of its own in the folder, with its key file in a config folder of its own. */
function place(env: Record<string, string> = {}): StartSettings {
  stores++;
  return testSettings({ AVIOOS_STORE: join(folder, `store-${stores}.db`), XDG_CONFIG_HOME: join(folder, `config-${stores}`), ...env });
}

async function seeded(settings: StartSettings): Promise<Kernel> {
  const kernel = await Kernel.open(settings.store);
  await loadSnapshot(asModel(kernel), await readSnapshot(SEED));
  return kernel;
}

/** A way to sign in, as the sign-in of a later step will keep it: under `sign-in`. */
async function addWay(kernel: Kernel, type: string, name: string): Promise<string> {
  return (await kernel.create({ parent_id: (await kernel.byUrn("sign-in"))!.id, doc: { name, type } })).id;
}

async function refusedBy(work: () => unknown): Promise<AtomError> {
  try {
    await work();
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
    const had = await keyOfStore(kernel, settings);
    expect(had.from).toBe("made");
    expect(had.key.length).toBe(32);
    expect(await kernel.keyFingerprint()).toBe(fingerprintOf(had.key));
    expect(statSync(settings.keyFile!).mode & 0o777).toBe(0o600);
    expect(statSync(join(settings.keyFile!, "..")).mode & 0o777).toBe(0o700);
    expect(readFileSync(settings.keyFile!, "utf8")).toBe(`${had.key.toString("hex")}\n`);

    // The next start finds it, and the store knows it.
    const again = await keyOfStore(kernel, settings);
    expect(again.from).toBe("file");
    expect(again.key.equals(had.key)).toBe(true);
    expect(again.fingerprinted).toBe(false);
    await kernel.close();
  });

  test("A37 a key from AVIOOS_KEY, and a store in memory has its key in memory only", async () => {
    const key = "0f".repeat(32);
    const settings = place({ AVIOOS_KEY: key });
    const kernel = await seeded(settings);
    const had = await keyOfStore(kernel, settings);
    expect(had.from).toBe("environment");
    expect(had.key.toString("hex")).toBe(key);
    expect(existsSync(settings.keyFile!)).toBe(false);
    await kernel.close();

    const memory = testSettings({ AVIOOS_STORE: ":memory:" });
    const inMemory = await Kernel.open(":memory:");
    expect((await keyOfStore(inMemory, memory)).from).toBe("memory");
    expect(await inMemory.keyFingerprint()).not.toBeNull();
    await inMemory.close();
  });

  test("A45 a key that does not match the store, or that cannot be found, stops Atom with store.key", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    await keyOfStore(kernel, settings);
    const fingerprint = await kernel.keyFingerprint();

    expect((await refusedBy(() => keyOfStore(kernel, { ...settings, key: "11".repeat(32) }))).code).toBe("store.key");
    rmSync(settings.keyFile!);
    expect((await refusedBy(() => keyOfStore(kernel, settings))).code).toBe("store.key");
    // Refusing changes nothing in the store, and makes no key.
    expect(await kernel.keyFingerprint()).toBe(fingerprint);
    expect(existsSync(settings.keyFile!)).toBe(false);
    await kernel.close();
  });

  test("A45 a store without a fingerprint gets the one of the key found; one that holds a way to sign in and no key found is refused", async () => {
    const found = place({ AVIOOS_KEY: "22".repeat(32) });
    const withWay = await seeded(found);
    await addWay(withWay, "atom.user.password", "a-password");
    const had = await keyOfStore(withWay, found);
    expect(had.fingerprinted).toBe(true);
    expect(await withWay.keyFingerprint()).toBe(fingerprintOf(Buffer.from("22".repeat(32), "hex")));
    await withWay.close();

    // Said `none`, left behind from another store, it replaces nothing where a key is found.
    const leftOver = place({ AVIOOS_KEY: "23".repeat(32), AVIOOS_KEY_REPLACED: "none" });
    const keyed = await seeded(leftOver);
    const kept = await addWay(keyed, "atom.user.password", "a-password");
    expect((await keyOfStore(keyed, leftOver)).forgotten).toBe(0);
    expect(await keyed.get(kept)).not.toBeNull();
    expect(await keyed.keyFingerprint()).toBe(fingerprintOf(Buffer.from("23".repeat(32), "hex")));
    await keyed.close();

    const none = place();
    const sealed = await seeded(none);
    await addWay(sealed, "atom.user.password", "a-password");
    expect((await refusedBy(() => keyOfStore(sealed, none))).code).toBe("store.key");
    expect(await sealed.keyFingerprint()).toBeNull();
    expect(existsSync(none.keyFile!)).toBe(false);
    await sealed.close();
  });

  test("A45 a key replaced on purpose makes the passwords, the second steps with their recovery codes and the secrets of providers gone, and the store gets its fingerprint", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    await keyOfStore(kernel, settings);

    const password = await addWay(kernel, "atom.user.password", "a-password");
    const totp = await addWay(kernel, "atom.user.totp", "an-app");
    const recovery = await addWay(kernel, "atom.user.recovery", "its-recovery-codes");
    const passkey = await addWay(kernel, "atom.user.passkey", "a-passkey");
    const idps = (await kernel.byUrn("idps"))!;
    const provider = (await kernel.create({ parent_id: idps.id, doc: { name: "a-provider", type: "atom.idp", client_id: "the-client", client_secret: "sealed" } })).id;

    const replacement = "33".repeat(32);
    const before = await kernel.keyFingerprint();
    // Said for another store, nothing is replaced, and nothing is forgotten.
    expect((await refusedBy(() => keyOfStore(kernel, { ...settings, key: replacement, keyReplaced: "0123456789abcdef" }))).code).toBe("store.key");
    expect((await refusedBy(() => keyOfStore(kernel, { ...settings, key: replacement, keyReplaced: "none" }))).code).toBe("store.key");
    expect(await kernel.get(password)).not.toBeNull();
    expect(await kernel.keyFingerprint()).toBe(before);

    const replaced = { ...settings, key: replacement, keyReplaced: replacing(before) };
    const had = await keyOfStore(kernel, replaced);
    expect(had.forgotten).toBe(4);
    expect(await kernel.keyFingerprint()).toBe(fingerprintOf(Buffer.from(replacement, "hex")));
    expect(await kernel.get(password)).toBeNull();
    expect(await kernel.get(totp)).toBeNull();
    expect(await kernel.get(recovery)).toBeNull();
    // A passkey is not sealed with the key: it stays, as does the provider, without its secret.
    expect(await kernel.get(passkey)).not.toBeNull();
    expect((await kernel.get(provider))!.doc).toEqual({ name: "a-provider", type: "atom.idp", client_id: "the-client" });

    // Said again with the key that now matches, nothing is replaced and nothing is forgotten.
    const later = await addWay(kernel, "atom.user.password", "a-later-password");
    expect((await keyOfStore(kernel, replaced)).forgotten).toBe(0);
    expect(await kernel.get(later)).not.toBeNull();

    // Left behind and the key lost again, it is said for a store that is no longer there.
    expect((await refusedBy(() => keyOfStore(kernel, { ...replaced, key: null }))).code).toBe("store.key");
    expect(await kernel.get(later)).not.toBeNull();
    await kernel.close();
  });

  test("A45 a key replaced on purpose when none is found is made, and only then", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    const first = await keyOfStore(kernel, settings);
    const password = await addWay(kernel, "atom.user.password", "a-password");
    rmSync(settings.keyFile!);

    const refusal = await refusedBy(() => keyOfStore(kernel, settings));
    expect(refusal.message).toContain(`AVIOOS_KEY_REPLACED=${replacing(await kernel.keyFingerprint())}`);
    expect(existsSync(settings.keyFile!)).toBe(false);

    const had = await keyOfStore(kernel, { ...settings, keyReplaced: replacing(await kernel.keyFingerprint()) });
    expect(had.from).toBe("made");
    expect(had.key.equals(first.key)).toBe(false);
    expect(await kernel.keyFingerprint()).toBe(fingerprintOf(had.key));
    expect(await kernel.get(password)).toBeNull();
    await kernel.close();
  });

  test("A45 a provider is something sealed: a store that holds one gets no key made for it", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    await kernel.create({ parent_id: (await kernel.byUrn("idps"))!.id, doc: { name: "a-provider", type: "atom.idp" } });
    expect((await refusedBy(() => keyOfStore(kernel, settings))).code).toBe("store.key");
    expect(existsSync(settings.keyFile!)).toBe(false);
    await kernel.close();
  });

  test("A37 a key file others can read, or that is not a key, is refused", async () => {
    const settings = place();
    const kernel = await seeded(settings);
    await keyOfStore(kernel, settings);
    chmodSync(settings.keyFile!, 0o640);
    expect((await refusedBy(() => keyOfStore(kernel, settings))).code).toBe("store.key");
    chmodSync(settings.keyFile!, 0o600);
    writeFileSync(settings.keyFile!, "not a key\n");
    expect((await refusedBy(() => keyOfStore(kernel, settings))).code).toBe("store.key");
    expect((await refusedBy(() => keyOfStore(kernel, { ...settings, key: "short" }))).code).toBe("store.key");
    await kernel.close();

    // Not a key also where any key would have been taken: a store without a fingerprint.
    const fresh = place({ AVIOOS_KEY: "ab".repeat(31) + "zz" });
    const unkeyed = await seeded(fresh);
    expect((await refusedBy(() => keyOfStore(unkeyed, fresh))).code).toBe("store.key");
    expect(await unkeyed.keyFingerprint()).toBeNull();
    await unkeyed.close();
  });

  test("DI3 macOS keychain backend passes key strictly over stdin to security -i, handles exit 44/45, and integrates with keyOfStore", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const items = new Map<string, string>();
    const kc = macKeychain((args, stdin) => {
      calls.push({ args, stdin });
      if (args[0] === "-i" && stdin) {
        const match = /^add-generic-password -s (\S+) -a (\S+) -w ([0-9a-fA-F]{64})\n$/.exec(stdin);
        if (!match) return { exitCode: 1, stdout: "", stderr: "bad stdin" };
        const [, svc, acct, hex] = match;
        expect(svc).toBe(KEYCHAIN_SERVICE);
        if (items.has(acct!)) return { exitCode: SECURITY_DUPLICATE, stdout: "", stderr: "dup" };
        items.set(acct!, hex!);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "find-generic-password") {
        const acct = args[args.indexOf("-a") + 1]!;
        const val = items.get(acct);
        if (val === undefined) return { exitCode: SECURITY_NOT_FOUND, stdout: "", stderr: "not found" };
        return { exitCode: 0, stdout: `${val}\n`, stderr: "" };
      }
      if (args[0] === "delete-generic-password") {
        const acct = args[args.indexOf("-a") + 1]!;
        if (!items.delete(acct)) return { exitCode: SECURITY_NOT_FOUND, stdout: "", stderr: "not found" };
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    });

    const settings = testSettings({ AVIOOS_STORE: join(folder, "kc-store.db"), AVIOOS_KEY_FILE: "keychain:work" }, { platform: "darwin" });
    const kernel = await seeded(settings);
    try {
      const made = await keyOfStore(kernel, settings, kc);
      expect(made.from).toBe("made");
      const hex = made.key.toString("hex");
      // DI3: secret key NEVER appeared in any command argv!
      for (const call of calls) {
        expect(call.args.join(" ")).not.toContain(hex);
      }
      expect(calls.some(c => c.args[0] === "-i" && c.stdin?.includes(hex))).toBe(true);

      const again = await keyOfStore(kernel, settings, kc);
      expect(again.from).toBe("keychain");
      expect(again.key.equals(made.key)).toBe(true);

      expect(kc.add("work", hex)).toBe(false);
      expect(kc.remove("work")).toBe(true);
      expect(kc.remove("work")).toBe(false);
      expect(kc.get("work")).toBeNull();
    } finally {
      await kernel.close();
    }

    const mem = memoryKeychain();
    expect(mem.get("default")).toBeNull();
    expect(mem.add("default", "ab".repeat(32))).toBe(true);
    expect(mem.get("default")).toBe("ab".repeat(32));
  });
});

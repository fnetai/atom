// A47 and what it decides: the start settings, from the environment or a file of the owner.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { defaultKeyFile, originOf, readSettings } from "./settings";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "atom-settings-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const store = join(folder, "atom.db");

/** What readSettings refuses, by its name. */
function refused(env: Record<string, string | undefined>): AtomError {
  try {
    readSettings(env);
  } catch (error) {
    if (error instanceof AtomError) return error;
    throw error;
  }
  throw new Error("the settings were taken");
}

function settingsFile(name: string, body: unknown, mode = 0o600): string {
  const file = join(folder, name);
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  chmodSync(file, mode);
  return file;
}

describe("server: start settings", () => {
  test("A47 without a store Atom does not start", () => {
    expect(refused({}).code).toBe("settings.invalid");
  });

  test("A41 nothing said, Atom listens on this machine's loopback addresses, on its port", () => {
    const settings = readSettings({ ATOM_STORE: store });
    expect(settings.listen).toEqual(["127.0.0.1", "::1"]);
    expect(settings.listenDefault).toBe(true);
    expect(settings.port).toBe(4280);
    expect(settings.store).toBe(store);
    expect(settings.tls).toBeNull();
    expect(originOf(settings, 4280)).toBe("http://localhost:4280");
  });

  test("A37 ATOM_KEY is taken out of the environment once it is read", () => {
    const env: Record<string, string | undefined> = { ATOM_STORE: ":memory:", ATOM_KEY: "ab".repeat(32) };
    const settings = readSettings(env);
    expect(settings.key).toBe("ab".repeat(32));
    expect("ATOM_KEY" in env).toBe(false);
  });

  test("A47 a setting from a file of the owner, and what the environment says wins", () => {
    const file = settingsFile("owner.json", { store, port: 5000, hosts: ["atom.test"] });
    const fromFile = readSettings({ ATOM_SETTINGS: file });
    expect(fromFile.port).toBe(5000);
    expect(fromFile.hosts).toEqual(["atom.test"]);
    expect(readSettings({ ATOM_SETTINGS: file, ATOM_PORT: "6000" }).port).toBe(6000);
  });

  test("A47 a file others can write, a file that is not JSON, or one that names what a file cannot hold, is refused", () => {
    expect(refused({ ATOM_SETTINGS: settingsFile("open.json", { store }, 0o664) }).code).toBe("settings.invalid");
    expect(refused({ ATOM_SETTINGS: settingsFile("words.json", "store = here") }).code).toBe("settings.invalid");
    // The key and a replaced key are said for a start, never kept in a file.
    expect(refused({ ATOM_SETTINGS: settingsFile("key.json", { store, key: "ab".repeat(32) }) }).code).toBe("settings.invalid");
    expect(refused({ ATOM_SETTINGS: settingsFile("replaced.json", { store, key_replaced: true }) }).code).toBe("settings.invalid");
    // Nor an administrator let back in (A55).
    expect(refused({ ATOM_SETTINGS: settingsFile("recover.json", { store, recover: "root" }) }).code).toBe("settings.invalid");
    expect(refused({ ATOM_SETTINGS: join(folder, "not-there.json") }).code).toBe("settings.invalid");
  });

  test("A47 a setting that cannot be is refused by name", () => {
    for (const env of [
      { ATOM_PORT: "65536" },
      { ATOM_PORT: "eighty" },
      { ATOM_LISTEN: "localhost" },
      { ATOM_LISTEN: "," },
      { ATOM_HOSTS: "atom.test/path" },
      { ATOM_HOSTS: "user@atom.test" },
      { ATOM_HOSTS: "atom.test:80" },
      { ATOM_ORIGIN: "http://localhost:4280/path" },
      { ATOM_ORIGIN: "ftp://localhost" },
      { ATOM_ORIGINS: "*" },
      { ATOM_ORIGINS: "null" },
      { ATOM_ORIGIN: "https://atom.test", ATOM_ORIGINS: "https://atom.test" },
      { ATOM_CERT: join(folder, "cert.pem") },
      { ATOM_CERT: join(folder, "no-cert.pem"), ATOM_CERT_KEY: join(folder, "no-key.pem") },
      { ATOM_PLAIN_HTTP: "maybe" },
      { ATOM_KEY_REPLACED: "please" },
      { ATOM_KEY_REPLACED: "yes" },
      { ATOM_KEY_REPLACED: "0123456789ABCDEF" },
      { ATOM_FRONT: "front.test" },
    ]) {
      expect(refused({ ATOM_STORE: store, ...env }).code).toBe("settings.invalid");
    }
  });

  test("W13 A40 what is refused says why", () => {
    expect(refused({ ATOM_STORE: store, ATOM_ORIGINS: "*" }).message).toContain("is never an origin");
    expect(refused({ ATOM_STORE: store, ATOM_ORIGINS: "null" }).message).toContain("is never an origin");
    expect(refused({ ATOM_STORE: store, ATOM_CERT: join(folder, "cert.pem") }).message).toContain("goes with its key");
  });

  test("A45 a replaced key is said for one store: the beginning of its fingerprint, or none", () => {
    expect(readSettings({ ATOM_STORE: store }).keyReplaced).toBeNull();
    expect(readSettings({ ATOM_STORE: store, ATOM_KEY_REPLACED: "none" }).keyReplaced).toBe("none");
    expect(readSettings({ ATOM_STORE: store, ATOM_KEY_REPLACED: "0123456789abcdef" }).keyReplaced).toBe("0123456789abcdef");
  });

  test("A41 a name the settings give is answered as Host carries it", () => {
    expect(readSettings({ ATOM_STORE: store, ATOM_HOSTS: "Atom.Test, atom.test:8443" }).hosts).toEqual(["atom.test", "atom.test:8443"]);
  });

  test("A43 Atom does not start on another address without a certificate, unless a front server is named or plain http is said", () => {
    expect(refused({ ATOM_STORE: store, ATOM_LISTEN: "0.0.0.0", ATOM_ORIGIN: "http://atom.test" }).code).toBe("settings.invalid");
    expect(refused({ ATOM_STORE: store, ATOM_LISTEN: "192.0.2.1", ATOM_ORIGIN: "http://atom.test" }).code).toBe("settings.invalid");
    expect(readSettings({ ATOM_STORE: store, ATOM_LISTEN: "0.0.0.0", ATOM_ORIGIN: "https://atom.test", ATOM_FRONT: "127.0.0.1" }).front).toEqual(["127.0.0.1"]);
    expect(readSettings({ ATOM_STORE: store, ATOM_LISTEN: "::", ATOM_ORIGIN: "http://atom.test", ATOM_PLAIN_HTTP: "yes" }).plainHttp).toBe(true);
    const cert = settingsFile("elsewhere.cert.pem", "certificate");
    const key = settingsFile("elsewhere.key.pem", "key");
    expect(readSettings({ ATOM_STORE: store, ATOM_LISTEN: "0.0.0.0", ATOM_ORIGIN: "https://atom.test", ATOM_CERT: cert, ATOM_CERT_KEY: key }).listen).toEqual(["0.0.0.0"]);
    // An address with a zone is an address, and not this machine.
    expect(refused({ ATOM_STORE: store, ATOM_LISTEN: "fe80::1%lo0" }).code).toBe("settings.invalid");
    // Every loopback address is this machine.
    expect(readSettings({ ATOM_STORE: store, ATOM_LISTEN: "127.0.0.2, 0:0:0:0:0:0:0:1" }).listen).toEqual(["127.0.0.2", "0:0:0:0:0:0:0:1"]);
  });

  test("A42 elsewhere than this machine, Atom's origin is set, never guessed", () => {
    expect(refused({ ATOM_STORE: store, ATOM_LISTEN: "0.0.0.0", ATOM_FRONT: "127.0.0.1" }).code).toBe("settings.invalid");
  });

  test("A40 a certificate goes with its key, and both are files", () => {
    const cert = settingsFile("cert.pem", "certificate");
    const key = settingsFile("key.pem", "key");
    const settings = readSettings({ ATOM_STORE: store, ATOM_CERT: cert, ATOM_CERT_KEY: key });
    expect(settings.tls).toEqual({ cert, key });
    expect(originOf(settings, 4280)).toBe("https://localhost:4280");
    expect(refused({ ATOM_STORE: store, ATOM_CERT_KEY: key }).code).toBe("settings.invalid");
    expect(refused({ ATOM_STORE: store, ATOM_CERT: folder, ATOM_CERT_KEY: key }).code).toBe("settings.invalid");
  });

  test("A37 the key file is named for the store and the folder it is in, under the owner's config folder", () => {
    const config = join(folder, "config");
    const expected = join(config, "atom", `atom.db-${createHash("sha256").update(folder).digest("hex").slice(0, 16)}.key`);
    expect(readSettings({ ATOM_STORE: store, XDG_CONFIG_HOME: config }).keyFile).toBe(expected);
    expect(defaultKeyFile(store, { HOME: folder })).toBe(join(folder, ".config", "atom", expected.split("/").pop()!));
    // Two names of one folder are one key.
    const linked = join(folder, "linked");
    mkdirSync(join(folder, "real"));
    symlinkSync(join(folder, "real"), linked);
    expect(defaultKeyFile(join(linked, "atom.db"), { HOME: folder })).toBe(defaultKeyFile(join(folder, "real", "atom.db"), { HOME: folder }));
    // A store in memory has no file for its key; another file can be named.
    expect(readSettings({ ATOM_STORE: ":memory:" }).keyFile).toBeNull();
    expect(readSettings({ ATOM_STORE: store, ATOM_KEY_FILE: join(folder, "the.key") }).keyFile).toBe(join(folder, "the.key"));
    expect(refused({ ATOM_STORE: join(folder, "no-folder", "atom.db") }).code).toBe("settings.invalid");
  });
});

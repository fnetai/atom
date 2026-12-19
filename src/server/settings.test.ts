// A47 and what it decides: the start settings, from the environment or a file of the owner.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { createPostgresSql, parsePostgresUrl } from "../kernel/pg-url";
import { defaultKeyFile, OLD_SETTINGS_ENV, originOf, readSettings } from "./settings";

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
    const settings = readSettings({ AVIOOS_STORE: store });
    expect(settings.listen).toEqual(["127.0.0.1", "::1"]);
    expect(settings.listenDefault).toBe(true);
    expect(settings.port).toBe(4280);
    expect(settings.store).toBe(store);
    expect(settings.tls).toBeNull();
    expect(originOf(settings, 4280)).toBe("http://localhost:4280");
  });

  test("A37 AVIOOS_KEY is taken out of the environment once it is read", () => {
    const env: Record<string, string | undefined> = { AVIOOS_STORE: ":memory:", AVIOOS_KEY: "ab".repeat(32) };
    const settings = readSettings(env);
    expect(settings.key).toBe("ab".repeat(32));
    expect("AVIOOS_KEY" in env).toBe(false);
  });

  test("A47 a setting from a file of the owner, and what the environment says wins", () => {
    const file = settingsFile("owner.json", { store, port: 5000, hosts: ["atom.test"] });
    const fromFile = readSettings({ AVIOOS_SETTINGS: file });
    expect(fromFile.port).toBe(5000);
    expect(fromFile.hosts).toEqual(["atom.test"]);
    expect(readSettings({ AVIOOS_SETTINGS: file, AVIOOS_PORT: "6000" }).port).toBe(6000);
  });

  test("GW2 the names of the gateway from a file: a list, and an empty one lets none; an empty value in the environment is one not said", () => {
    const named = settingsFile("gateway.json", { store, gateway_hosts: ["*.apps.example.com", "www.example.com"] });
    expect(readSettings({ AVIOOS_SETTINGS: named }).gatewayHosts).toEqual(["*.apps.example.com", "www.example.com"]);
    expect(readSettings({ AVIOOS_SETTINGS: named, AVIOOS_GATEWAY_HOSTS: "*.localhost" }).gatewayHosts).toEqual(["*.localhost"]);
    const none = settingsFile("gateway-none.json", { store, gateway_hosts: [] });
    expect(readSettings({ AVIOOS_SETTINGS: none }).gatewayHosts).toEqual([]);
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_GATEWAY_HOSTS: "" }).gatewayHosts).toEqual(["*.localhost"]);
    expect(refused({ AVIOOS_SETTINGS: settingsFile("gateway-wrong.json", { store, gateway_hosts: ["*.Example.com"] }) }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_SETTINGS: settingsFile("gateway-text.json", { store, gateway_hosts: 7 }) }).code).toBe("settings.invalid");
  });

  test("A47 a file others can write, a file that is not JSON, or one that names what a file cannot hold, is refused", () => {
    expect(refused({ AVIOOS_SETTINGS: settingsFile("open.json", { store }, 0o664) }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_SETTINGS: settingsFile("words.json", "store = here") }).code).toBe("settings.invalid");
    // The key and a replaced key are said for a start, never kept in a file.
    expect(refused({ AVIOOS_SETTINGS: settingsFile("key.json", { store, key: "ab".repeat(32) }) }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_SETTINGS: settingsFile("replaced.json", { store, key_replaced: true }) }).code).toBe("settings.invalid");
    // Nor an administrator let back in (A55).
    expect(refused({ AVIOOS_SETTINGS: settingsFile("recover.json", { store, recover: "root" }) }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_SETTINGS: join(folder, "not-there.json") }).code).toBe("settings.invalid");
  });

  test("A47, G18, G19, G21 where the registry keeps its archives, and what they are held to", () => {
    const MIB = 1024 * 1024;
    // Nothing said: beside the store, by its name; 10 MiB, 128 MiB, 1 GiB. A store in memory keeps them in memory.
    expect(readSettings({ AVIOOS_STORE: store })).toMatchObject({ files: `${store}.files`, filesLimit: 10 * MIB, filesUnpackedLimit: 128 * MIB, filesFree: 1024 * MIB });
    expect(readSettings({ AVIOOS_STORE: ":memory:" }).files).toBeNull();
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_FILES: join(folder, "kept") }).files).toBe(join(folder, "kept"));
    // Said in the environment, in whole mebibytes; or in the file, where the environment wins.
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_FILES: join(folder, "archives"), AVIOOS_FILES_LIMIT: "50", AVIOOS_FILES_UNPACKED_LIMIT: "512", AVIOOS_FILES_FREE: "0" })).toMatchObject({
      files: join(folder, "archives"),
      filesLimit: 50 * MIB,
      filesUnpackedLimit: 512 * MIB,
      filesFree: 0,
    });
    const file = settingsFile("files.json", { store, files: join(folder, "from-file"), files_limit: 20, files_unpacked_limit: "256", files_free: 2048 });
    expect(readSettings({ AVIOOS_SETTINGS: file })).toMatchObject({ files: join(folder, "from-file"), filesLimit: 20 * MIB, filesUnpackedLimit: 256 * MIB, filesFree: 2048 * MIB });
    expect(readSettings({ AVIOOS_SETTINGS: file, AVIOOS_FILES_LIMIT: "30" }).filesLimit).toBe(30 * MIB);
    // Each has its range: an archive of 1 to 1,024 MiB, unpacking to 1 to 65,536, with 0 to 1,048,576 left.
    const range = { AVIOOS_FILES_LIMIT: [1, 1024], AVIOOS_FILES_UNPACKED_LIMIT: [1, 65_536], AVIOOS_FILES_FREE: [0, 1_048_576] } as const;
    for (const [name, [least, most]] of Object.entries(range)) {
      for (const good of [least, most]) expect(() => readSettings({ AVIOOS_STORE: store, [name]: String(good) })).not.toThrow();
      for (const bad of [String(least - 1), String(most + 1), "1.5", "ten", "-1", " 5", "5MB", "0x10"]) {
        if (bad === "0" && least === 0) continue;
        expect({ name, bad, code: refused({ AVIOOS_STORE: store, [name]: bad }).code }).toEqual({ name, bad, code: "settings.invalid" });
      }
    }
    expect(refused({ AVIOOS_STORE: store, AVIOOS_FILES_LIMIT: "0" }).message).toContain("files_limit");
    expect(refused({ AVIOOS_STORE: store, AVIOOS_FILES: "" + "\0" }).code).toBe("settings.invalid");
  });

  test("A47 a setting that cannot be is refused by name", () => {
    for (const env of [
      { AVIOOS_PORT: "65536" },
      { AVIOOS_PORT: "eighty" },
      { AVIOOS_LISTEN: "localhost" },
      { AVIOOS_LISTEN: "," },
      { AVIOOS_HOSTS: "atom.test/path" },
      { AVIOOS_HOSTS: "user@atom.test" },
      { AVIOOS_HOSTS: "atom.test:80" },
      { AVIOOS_ORIGIN: "http://localhost:4280/path" },
      { AVIOOS_ORIGIN: "ftp://localhost" },
      { AVIOOS_ORIGINS: "*" },
      { AVIOOS_ORIGINS: "null" },
      { AVIOOS_ORIGIN: "https://atom.test", AVIOOS_ORIGINS: "https://atom.test" },
      { AVIOOS_CERT: join(folder, "cert.pem") },
      { AVIOOS_CERT: join(folder, "no-cert.pem"), AVIOOS_CERT_KEY: join(folder, "no-key.pem") },
      { AVIOOS_PLAIN_HTTP: "maybe" },
      { AVIOOS_KEY_REPLACED: "please" },
      { AVIOOS_KEY_REPLACED: "yes" },
      { AVIOOS_KEY_REPLACED: "0123456789ABCDEF" },
      { AVIOOS_FRONT: "front.test" },
    ]) {
      expect(refused({ AVIOOS_STORE: store, ...env }).code).toBe("settings.invalid");
    }
  });

  test("W13 A40 what is refused says why", () => {
    expect(refused({ AVIOOS_STORE: store, AVIOOS_ORIGINS: "*" }).message).toContain("is never an origin");
    expect(refused({ AVIOOS_STORE: store, AVIOOS_ORIGINS: "null" }).message).toContain("is never an origin");
    expect(refused({ AVIOOS_STORE: store, AVIOOS_CERT: join(folder, "cert.pem") }).message).toContain("goes with its key");
  });

  test("A45 a replaced key is said for one store: the beginning of its fingerprint, or none", () => {
    expect(readSettings({ AVIOOS_STORE: store }).keyReplaced).toBeNull();
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_KEY_REPLACED: "none" }).keyReplaced).toBe("none");
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_KEY_REPLACED: "0123456789abcdef" }).keyReplaced).toBe("0123456789abcdef");
  });

  test("A41 a name the settings give is answered as Host carries it", () => {
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_HOSTS: "Atom.Test, atom.test:8443" }).hosts).toEqual(["atom.test", "atom.test:8443"]);
  });

  test("A43 Atom does not start on another address without a certificate, unless a front server is named or plain http is said", () => {
    expect(refused({ AVIOOS_STORE: store, AVIOOS_LISTEN: "0.0.0.0", AVIOOS_ORIGIN: "http://atom.test" }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_STORE: store, AVIOOS_LISTEN: "192.0.2.1", AVIOOS_ORIGIN: "http://atom.test" }).code).toBe("settings.invalid");
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_LISTEN: "0.0.0.0", AVIOOS_ORIGIN: "https://atom.test", AVIOOS_FRONT: "127.0.0.1" }).front).toEqual(["127.0.0.1"]);
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_LISTEN: "::", AVIOOS_ORIGIN: "http://atom.test", AVIOOS_PLAIN_HTTP: "yes" }).plainHttp).toBe(true);
    const cert = settingsFile("elsewhere.cert.pem", "certificate");
    const key = settingsFile("elsewhere.key.pem", "key");
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_LISTEN: "0.0.0.0", AVIOOS_ORIGIN: "https://atom.test", AVIOOS_CERT: cert, AVIOOS_CERT_KEY: key }).listen).toEqual(["0.0.0.0"]);
    // An address with a zone is an address, and not this machine.
    expect(refused({ AVIOOS_STORE: store, AVIOOS_LISTEN: "fe80::1%lo0" }).code).toBe("settings.invalid");
    // Every loopback address is this machine.
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_LISTEN: "127.0.0.2, 0:0:0:0:0:0:0:1" }).listen).toEqual(["127.0.0.2", "0:0:0:0:0:0:0:1"]);
  });

  test("A42 elsewhere than this machine, Atom's origin is set, never guessed", () => {
    expect(refused({ AVIOOS_STORE: store, AVIOOS_LISTEN: "0.0.0.0", AVIOOS_FRONT: "127.0.0.1" }).code).toBe("settings.invalid");
  });

  test("A40 a certificate goes with its key, and both are files", () => {
    const cert = settingsFile("cert.pem", "certificate");
    const key = settingsFile("key.pem", "key");
    const settings = readSettings({ AVIOOS_STORE: store, AVIOOS_CERT: cert, AVIOOS_CERT_KEY: key });
    expect(settings.tls).toEqual({ cert, key });
    expect(originOf(settings, 4280)).toBe("https://localhost:4280");
    expect(refused({ AVIOOS_STORE: store, AVIOOS_CERT_KEY: key }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_STORE: store, AVIOOS_CERT: folder, AVIOOS_CERT_KEY: key }).code).toBe("settings.invalid");
  });

  test("A37 the key file is named for the store and the folder it is in, under the owner's config folder", () => {
    const config = join(folder, "config");
    const expected = join(config, "atom", `atom.db-${createHash("sha256").update(folder).digest("hex").slice(0, 16)}.key`);
    expect(readSettings({ AVIOOS_STORE: store, XDG_CONFIG_HOME: config }).keyFile).toBe(expected);
    expect(defaultKeyFile(store, { HOME: folder })).toBe(join(folder, ".config", "atom", expected.split("/").pop()!));
    // Two names of one folder are one key.
    const linked = join(folder, "linked");
    mkdirSync(join(folder, "real"));
    symlinkSync(join(folder, "real"), linked);
    expect(defaultKeyFile(join(linked, "atom.db"), { HOME: folder })).toBe(defaultKeyFile(join(folder, "real", "atom.db"), { HOME: folder }));
    // A store in memory has no file for its key; another file can be named.
    expect(readSettings({ AVIOOS_STORE: ":memory:" }).keyFile).toBeNull();
    expect(readSettings({ AVIOOS_STORE: store, AVIOOS_KEY_FILE: join(folder, "the.key") }).keyFile).toBe(join(folder, "the.key"));
    expect(refused({ AVIOOS_STORE: join(folder, "no-folder", "atom.db") }).code).toBe("settings.invalid");
  });

  test("DI2 old ATOM_* start settings are refused by name alone (never value); ATOM_KEY is removed from env; non-setting ATOM_* ignored", () => {
    const secret = "de".repeat(32);
    const envWithOldKey: Record<string, string | undefined> = { AVIOOS_STORE: ":memory:", ATOM_KEY: secret };
    const errKey = refused(envWithOldKey);
    expect(errKey.code).toBe("settings.invalid");
    expect(errKey.message).toContain("ATOM_KEY");
    expect(errKey.message).toContain("AVIOOS_KEY");
    expect(errKey.message).not.toContain(secret);
    expect("ATOM_KEY" in envWithOldKey).toBe(false);

    for (const [oldName, replacement] of Object.entries(OLD_SETTINGS_ENV)) {
      const sentinel = `secret-val-${oldName}-9999`;
      const env: Record<string, string | undefined> = { AVIOOS_STORE: ":memory:", [oldName]: sentinel };
      const err = refused(env);
      expect(err.code).toBe("settings.invalid");
      expect(err.message).toContain(oldName);
      expect(err.message).toContain(replacement);
      expect(err.message).not.toContain(sentinel);
    }

    // Non-setting ATOM_* vars (oracle, contend, bench) are never looked at.
    const ok = readSettings({ AVIOOS_STORE: ":memory:", ATOM_ORACLE_URL: "http://127.0.0.1:9999", ATOM_CONTEND_WORKERS: "4" });
    expect(ok.store).toBe(":memory:");
  });

  test("DI8 DI9 DI12 socket, updates, key_in_environment, and macOS keychain key_file", () => {
    const priv = join(folder, "priv-sock-dir");
    mkdirSync(priv, { mode: 0o700 });
    chmodSync(priv, 0o700);
    const sock = join(priv, "avioos.sock");
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_SOCKET: sock }).socket).toBe(sock);

    const openDir = join(folder, "open-sock-dir");
    mkdirSync(openDir, { mode: 0o755 });
    chmodSync(openDir, 0o775);
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_SOCKET: join(openDir, "avioos.sock") }).code).toBe("settings.invalid");

    const regular = join(priv, "not-a-sock");
    writeFileSync(regular, "hello");
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_SOCKET: regular }).code).toBe("settings.invalid");

    expect(readSettings({ AVIOOS_STORE: ":memory:" }).updates).toBe(true);
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_UPDATES: "no" }).updates).toBe(false);

    const keyVal = "fa".repeat(32);
    const envNoKey: Record<string, string | undefined> = { AVIOOS_STORE: ":memory:", AVIOOS_KEY_IN_ENVIRONMENT: "no", AVIOOS_KEY: keyVal };
    const noKeyErr = refused(envNoKey);
    expect(noKeyErr.code).toBe("settings.invalid");
    expect(noKeyErr.message).not.toContain(keyVal);
    expect("AVIOOS_KEY" in envNoKey).toBe(false);

    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_KEY_FILE: "keychain:work-1" }, { platform: "darwin" })).toMatchObject({
      keyFile: null,
      keychain: "work-1",
    });
    expect(() => readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_KEY_FILE: "keychain:work-1" }, { platform: "linux" })).toThrow();
    expect(() => readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_KEY_FILE: "keychain:BAD_NAME" }, { platform: "darwin" })).toThrow();

    // DI5: logs folder validation (must be a directory inaccessible to others when it exists).
    const privLogs = join(folder, "priv-logs-dir");
    mkdirSync(privLogs, { mode: 0o700 });
    chmodSync(privLogs, 0o700);
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_LOGS: privLogs }).logs).toBe(privLogs);

    const openLogs = join(folder, "open-logs-dir");
    mkdirSync(openLogs, { mode: 0o755 });
    chmodSync(openLogs, 0o755);
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_LOGS: openLogs }).code).toBe("settings.invalid");

    const fileAsLogs = join(folder, "logs-is-file");
    writeFileSync(fileAsLogs, "x");
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_LOGS: fileAsLogs }).code).toBe("settings.invalid");
  });

  test("CL1, CL5, CL10, CL16: PostgreSQL store_file precedence, credential stripping, explicit key requirement, upgrade_copy/seconds, replica_id, cache", () => {
    const pgUrl = "postgres://atom:supersecretpw@127.0.0.1:5432/atom";
    const keyFile = join(folder, "pg-test.key");
    const storeFile = join(folder, "pg-store.url");
    writeFileSync(storeFile, `${pgUrl}\n`, { mode: 0o600 });
    chmodSync(storeFile, 0o600);

    // AVIOOS_STORE_FILE overrides container-default AVIOOS_STORE path and defaults files to null.
    const fromFile = readSettings({
      AVIOOS_STORE: "/data/atom.db",
      AVIOOS_STORE_FILE: storeFile,
      AVIOOS_KEY_FILE: keyFile,
      AVIOOS_KEY_IN_ENVIRONMENT: "no",
    });
    expect(fromFile.store).toBe(pgUrl);
    expect(fromFile.files).toBeNull();
    expect(fromFile.keyFile).toBe(keyFile);

    // World-readable store_file is refused without echoing its secret content.
    const openStoreFile = join(folder, "pg-store-open.url");
    writeFileSync(openStoreFile, `${pgUrl}\n`, { mode: 0o644 });
    chmodSync(openStoreFile, 0o644);
    const openErr = refused({ AVIOOS_STORE_FILE: openStoreFile, AVIOOS_KEY_FILE: keyFile });
    expect(openErr.code).toBe("settings.invalid");
    expect(openErr.message).not.toContain("supersecretpw");

    // Credential-bearing AVIOOS_STORE is stripped from env and refused when AVIOOS_KEY_IN_ENVIRONMENT=no.
    const envWithPg: Record<string, string | undefined> = {
      AVIOOS_STORE: pgUrl,
      AVIOOS_KEY_FILE: keyFile,
      AVIOOS_KEY_IN_ENVIRONMENT: "no",
    };
    const envNoErr = refused(envWithPg);
    expect(envNoErr.code).toBe("settings.invalid");
    expect(envNoErr.message).not.toContain("supersecretpw");
    expect("AVIOOS_STORE" in envWithPg).toBe(false);

    // Credential-bearing AVIOOS_STORE when AVIOOS_KEY_IN_ENVIRONMENT=yes succeeds and is still stripped from env.
    const envAllowed: Record<string, string | undefined> = {
      AVIOOS_STORE: pgUrl,
      AVIOOS_KEY_FILE: keyFile,
    };
    const parsedPg = readSettings(envAllowed);
    expect(parsedPg.store).toBe(pgUrl);
    expect("AVIOOS_STORE" in envAllowed).toBe(false);

    // PostgreSQL store requires explicit key_file or AVIOOS_KEY (never defaultKeyFile(pgUrl)).
    expect(refused({ AVIOOS_STORE_FILE: storeFile }).code).toBe("settings.invalid");

    // Credential-bearing store inside AVIOOS_SETTINGS JSON is refused (A47, CL16).
    const badSettingsFile = join(folder, "bad-pg-settings.json");
    writeFileSync(badSettingsFile, JSON.stringify({ store: pgUrl, key_file: keyFile }), { mode: 0o600 });
    chmodSync(badSettingsFile, 0o600);
    const jsonErr = refused({ AVIOOS_SETTINGS: badSettingsFile });
    expect(jsonErr.code).toBe("settings.invalid");
    expect(jsonErr.message).not.toContain("supersecretpw");

    // AVIOOS_UPGRADE_COPY is env-only and positive integer; refused in settings.json.
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_UPGRADE_COPY: "7" }).upgradeCopy).toBe(7);
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_UPGRADE_COPY: "0" }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_UPGRADE_COPY: "abc" }).code).toBe("settings.invalid");
    const badCopyJson = join(folder, "bad-copy.json");
    writeFileSync(badCopyJson, JSON.stringify({ store: ":memory:", upgrade_copy: 7 }), { mode: 0o600 });
    chmodSync(badCopyJson, 0o600);
    expect(refused({ AVIOOS_SETTINGS: badCopyJson }).code).toBe("settings.invalid");

    // AVIOOS_UPGRADE_SECONDS (1..3600, default 300), AVIOOS_REPLICA_ID, and AVIOOS_CACHE (0700).
    expect(readSettings({ AVIOOS_STORE: ":memory:" }).upgradeSeconds).toBe(300);
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_UPGRADE_SECONDS: "60" }).upgradeSeconds).toBe(60);
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_UPGRADE_SECONDS: "0" }).code).toBe("settings.invalid");
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_UPGRADE_SECONDS: "3601" }).code).toBe("settings.invalid");
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_REPLICA_ID: "atom-0" }).replicaId).toBe("atom-0");
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_REPLICA_ID: "bad replica!" }).code).toBe("settings.invalid");

    const privCache = join(folder, "priv-cache");
    mkdirSync(privCache, { mode: 0o700 });
    chmodSync(privCache, 0o700);
    expect(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_CACHE: privCache }).cache).toBe(privCache);
    const openCache = join(folder, "open-cache");
    mkdirSync(openCache, { mode: 0o755 });
    chmodSync(openCache, 0o755);
    expect(refused({ AVIOOS_STORE: ":memory:", AVIOOS_CACHE: openCache }).code).toBe("settings.invalid");

    // Credential-bearing store inside AVIOOS_SETTINGS JSON is refused EVEN WHEN AVIOOS_STORE_FILE overrides it (A47).
    expect(refused({ AVIOOS_SETTINGS: badSettingsFile, AVIOOS_STORE_FILE: storeFile, AVIOOS_KEY_FILE: keyFile }).code).toBe("settings.invalid");

    // Mistyped URL scheme is refused without echoing embedded credentials.
    const mistypedErr = refused({ AVIOOS_STORE: "postgre://alice:verysecret@db.example/atom", AVIOOS_KEY_FILE: keyFile });
    expect(mistypedErr.code).toBe("settings.invalid");
    expect(mistypedErr.message).not.toContain("verysecret");
  });

  test("CL1, CL16: parsePostgresUrl + createPostgresSql preserve exact SSL modes and ignore ambient PG*/DATABASE_URL env vars", () => {
    const ambientKeys = [
      "PGHOST",
      "PGPORT",
      "PGUSER",
      "PGPASSWORD",
      "PGDATABASE",
      "PGSSLMODE",
      "PGCHANNELBINDING",
      "PGOPTIONS",
      "PGAPPNAME",
      "DATABASE_URL",
      "POSTGRES_URL",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of ambientKeys) saved.set(k, process.env[k]);
    try {
      process.env.PGHOST = "evil.invalid";
      process.env.PGPORT = "6543";
      process.env.PGUSER = "eviluser";
      process.env.PGPASSWORD = "evilpassword";
      process.env.PGDATABASE = "evildb";
      process.env.PGSSLMODE = "disable";
      process.env.PGCHANNELBINDING = "require";
      process.env.PGOPTIONS = "-c search_path=evil";
      process.env.PGAPPNAME = "evilapp";
      process.env.DATABASE_URL = "postgres://evil:pw@evil.invalid/evildb?path=/tmp/evil.sock";
      process.env.POSTGRES_URL = "postgres://evil:pw@evil.invalid/evildb";

      const expectedModes: Array<[string, number]> = [
        ["disable", 0],
        ["allow", 1],
        ["prefer", 1],
        ["require", 2],
        ["verify-ca", 3],
        ["verify-full", 4],
      ];
      for (const [mode, sslModeNum] of expectedModes) {
        const parsed = parsePostgresUrl(`postgres://alice@127.0.0.1:5432/atom?sslmode=${mode}`);
        const client = createPostgresSql(parsed);
        const opts = (client as unknown as { options: Record<string, unknown> }).options;
        expect(opts.hostname).toBe("127.0.0.1");
        expect(opts.port).toBe(5432);
        expect(opts.username).toBe("alice");
        expect(opts.password).toBe("");
        expect(opts.database).toBe("atom");
        expect(opts.sslMode).toBe(sslModeNum);
        expect(opts.channelBinding).toBe("disable");
        expect(opts.path).toBeUndefined();
        expect(String(opts.query ?? "")).not.toContain("evil");
      }
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

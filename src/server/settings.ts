// The start settings: what decides how Atom is reached (A47). Read once, when Atom starts,
// from its environment or from a file of its owner; never from the store, and no request
// changes them. See .justai/expert/how-do-i-start-atom.md for each of them.

import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { AtomError } from "../../contract/model";
import { isPattern, withoutPort } from "./gateway/names";

/** Where Atom listens when nothing else is said. */
export const DEFAULT_PORT = 4280;

/** A41: this machine, and nothing else. */
export const LOOPBACK = ["127.0.0.1", "::1"] as const;

export interface StartSettings {
  /** The store file, as an absolute path, or `:memory:`. */
  store: string;
  /** 0 asks the system for a free port. */
  port: number;
  /** The addresses Atom listens on. */
  listen: string[];
  /** Whether `listen` is what Atom takes when nothing is said: both loopback addresses. */
  listenDefault: boolean;
  /** Names Atom answers in `Host` beside the loopback ones (A41), as `Host` carries them. */
  hosts: string[];
  /** A40: the certificate and its key, as files. */
  tls: { cert: string; key: string } | null;
  /** A37: where the key of the installation is kept; null for a store in memory. */
  keyFile: string | null;
  /** A37: the key given in the environment, as 64 hex digits; taken out of the environment once read. */
  key: string | null;
  /**
   * A45: the key was replaced on purpose, for this one start of this one store: the first
   * 16 hex digits of the fingerprint the store has (which the refusal shows), or `none`
   * for a store that has none. A value left behind names a store that is no longer there.
   */
  keyReplaced: string | null;
  /** A55: the administrator let back in from this machine, said for one start. */
  recover: string | null;
  /** A43: plain `http` from other machines is answered. */
  plainHttp: boolean;
  /** A43: the addresses of the front server, the only ones whose forwarded headers count. */
  front: string[];
  /** A42: Atom's own origin; null means the default, which needs the port. */
  origin: string | null;
  /** W13: the other origins that may read answers. */
  origins: string[];
  /** G21: the folder of the registry's archives; null for a store in memory, which keeps them in memory. */
  files: string | null;
  /** G19: the longest archive, in bytes. */
  filesLimit: number;
  /** G18: the most an archive unpacks to, in bytes. */
  filesUnpackedLimit: number;
  /** G21: the room the disk of the archives has to have left for an upload to be taken, in bytes. */
  filesFree: number;
  /** GW2: the names the gateway may answer: names, and `*.<name>` for every name that is one label more. */
  gatewayHosts: string[];
  /** GW12: all that the gateway keeps unpacked together, in bytes. */
  gatewayUnpackedLimit: number;
  /** F6: how many processes of flows Atom keeps. */
  flows: number;
  /** F10: how long a run may take, in seconds. */
  flowSeconds: number;
  /** RN14: how many runs that wait are kept at most. */
  runs: number;
  /** RN13: how many days a run lives at most. */
  runDays: number;
}

/** G19, G18, G21: what the archives are held to when nothing is said, in mebibytes. */
export const FILES_LIMIT_MIB = 10;
export const FILES_UNPACKED_LIMIT_MIB = 128;
export const FILES_FREE_MIB = 1024;
/** GW12: all that the gateway keeps unpacked when nothing is said, in mebibytes. */
export const GATEWAY_UNPACKED_LIMIT_MIB = 1024;
/** F6, F10: the processes of flows Atom keeps, and the seconds a run may take, when nothing is said. */
export const FLOWS = 8;
export const FLOW_SECONDS = 30;
/** F10: the longest a run may be let take: four minutes. The server keeps a connection for 255 seconds at most, and what comes before a run takes some of them. */
export const FLOW_SECONDS_AT_MOST = 240;
/** RN13, RN14: the runs that wait Atom keeps, and the days one lives, when nothing is said. */
export const RUNS = 10_000;
export const RUN_DAYS = 30;
const MIB = 1024 * 1024;

type Environment = Record<string, string | undefined>;

/** What the file of settings may name, and how. The key itself and a replaced key are not kept in a file (A47). */
const IN_FILE = ["store", "port", "listen", "hosts", "cert", "cert_key", "key_file", "plain_http", "front", "origin", "origins", "files", "files_limit", "files_unpacked_limit", "files_free", "gateway_hosts", "gateway_unpacked_limit", "flows", "flow_seconds", "runs", "run_days"] as const;
type InFile = (typeof IN_FILE)[number];

/** The environment's name for each setting a file may hold too. */
const IN_ENVIRONMENT: Record<InFile, string> = {
  store: "ATOM_STORE",
  port: "ATOM_PORT",
  listen: "ATOM_LISTEN",
  hosts: "ATOM_HOSTS",
  cert: "ATOM_CERT",
  cert_key: "ATOM_CERT_KEY",
  key_file: "ATOM_KEY_FILE",
  plain_http: "ATOM_PLAIN_HTTP",
  front: "ATOM_FRONT",
  origin: "ATOM_ORIGIN",
  origins: "ATOM_ORIGINS",
  files: "ATOM_FILES",
  files_limit: "ATOM_FILES_LIMIT",
  files_unpacked_limit: "ATOM_FILES_UNPACKED_LIMIT",
  files_free: "ATOM_FILES_FREE",
  gateway_hosts: "ATOM_GATEWAY_HOSTS",
  gateway_unpacked_limit: "ATOM_GATEWAY_UNPACKED_LIMIT",
  flows: "ATOM_FLOWS",
  flow_seconds: "ATOM_FLOW_SECONDS",
  runs: "ATOM_RUNS",
  run_days: "ATOM_RUN_DAYS",
};

/**
 * A47. Reads the start settings from `env` and from the file `ATOM_SETTINGS` names; what
 * the environment says wins. `ATOM_KEY` is taken out of `env` once it is read (A37). A
 * setting that cannot be is `settings.invalid`, with what was wrong.
 */
export function readSettings(env: Environment = process.env): StartSettings {
  // A37: out of the environment Atom gives to what it starts. Bun.spawn without `env` still
  // passes on the environment the process was started with, so everything Atom starts is
  // given its environment explicitly.
  const key = env.ATOM_KEY;
  delete env.ATOM_KEY;

  const file = env.ATOM_SETTINGS ? readFile(env.ATOM_SETTINGS) : {};
  const said = (name: InFile): unknown => {
    const fromEnvironment = env[IN_ENVIRONMENT[name]];
    return fromEnvironment !== undefined && fromEnvironment !== "" ? fromEnvironment : file[name];
  };

  const store = readStore(said("store"));
  const port = readPort(said("port"));
  const listenSaid = said("listen");
  const listen = listenSaid === undefined ? [...LOOPBACK] : list(listenSaid, "listen").map(address => readAddress(address, "listen"));
  if (listen.length === 0) throw invalid("listen", "names no address");
  const hosts = list(said("hosts") ?? [], "hosts").map(readHost);
  const tls = readTls(said("cert"), said("cert_key"));
  const plainHttp = yesOrNo(said("plain_http") ?? false, "plain_http");
  const front = list(said("front") ?? [], "front").map(address => readAddress(address, "front"));
  const origin = said("origin") === undefined ? null : readOrigin(said("origin"), "origin");
  const origins = list(said("origins") ?? [], "origins").map(value => readOrigin(value, "origins"));
  if (origin !== null && origins.includes(origin)) throw invalid("origins", "names Atom's own origin");

  // A43: elsewhere than this machine, only with a certificate, a front server, or when said.
  const elsewhere = listen.filter(address => !isLoopback(address));
  if (elsewhere.length > 0 && tls === null && front.length === 0 && !plainHttp) {
    throw invalid("listen", `${elsewhere.join(", ")} is not this machine: give a certificate, name the front server, or say plain_http`);
  }
  if (elsewhere.length > 0 && origin === null) throw invalid("origin", "is needed when Atom listens elsewhere than this machine");

  // GW2: unsaid, the names under `localhost` where Atom answers this machine only and has no certificate; elsewhere none.
  const gatewaySaid = said("gateway_hosts");
  const gatewayHosts = gatewaySaid === undefined ? (elsewhere.length === 0 && tls === null ? ["*.localhost"] : []) : list(gatewaySaid, "gateway_hosts").map(readGatewayHost);
  const own = ownNames({ hosts, origin, origins });
  const taken = gatewayHosts.find(name => own.includes(name));
  if (taken !== undefined) throw invalid("gateway_hosts", `${JSON.stringify(taken)} is one of Atom's own names, or of an origin that may read its answers`);

  // GW12: all that is unpacked together holds at least four times what one archive may unpack to: a quarter of it, a scope's share, holds any one archive.
  const filesUnpackedLimit = mebibytes(said("files_unpacked_limit"), "files_unpacked_limit", FILES_UNPACKED_LIMIT_MIB, 1, 65_536);
  const gatewayUnpackedLimit = mebibytes(said("gateway_unpacked_limit"), "gateway_unpacked_limit", Math.max(GATEWAY_UNPACKED_LIMIT_MIB, (4 * filesUnpackedLimit) / MIB), 1, 1_048_576);
  if (gatewayUnpackedLimit < 4 * filesUnpackedLimit) throw invalid("gateway_unpacked_limit", "is less than four times what one archive may unpack to (files_unpacked_limit)");

  const keyReplaced = readReplaced(env.ATOM_KEY_REPLACED);
  // A55: said for one start, in the environment only, as a replaced key is (A47).
  const recover = env.ATOM_RECOVER === undefined || env.ATOM_RECOVER.trim() === "" ? null : env.ATOM_RECOVER.trim();
  const keyFileSaid = said("key_file");
  const keyFile = keyFileSaid !== undefined ? readPath(keyFileSaid, "key_file") : store === ":memory:" ? null : defaultKeyFile(store, env);
  // G21: beside the store, by its name; a store in memory keeps its archives in memory unless a folder is said.
  const filesSaid = said("files");
  const files = filesSaid !== undefined ? readPath(filesSaid, "files") : store === ":memory:" ? null : `${store}.files`;

  return {
    store,
    port,
    listen,
    listenDefault: listenSaid === undefined,
    hosts,
    tls,
    keyFile,
    key: key === undefined || key === "" ? null : key,
    keyReplaced,
    recover,
    plainHttp,
    front,
    origin,
    origins,
    files,
    filesLimit: mebibytes(said("files_limit"), "files_limit", FILES_LIMIT_MIB, 1, 1024),
    filesUnpackedLimit,
    filesFree: mebibytes(said("files_free"), "files_free", FILES_FREE_MIB, 0, 1_048_576),
    gatewayHosts,
    gatewayUnpackedLimit,
    flows: whole(said("flows"), "flows", FLOWS, 1, 256),
    flowSeconds: whole(said("flow_seconds"), "flow_seconds", FLOW_SECONDS, 1, FLOW_SECONDS_AT_MOST),
    runs: whole(said("runs"), "runs", RUNS, 1, 100_000),
    runDays: whole(said("run_days"), "run_days", RUN_DAYS, 1, 365),
  };
}

/**
 * GW2: Atom's own names, the name of its origin and of every origin that may read its
 * answers (W13), each without its port: none of them is ever a host of the gateway, as
 * pages under one name share its cookies whatever the port.
 */
export function ownNames(settings: Pick<StartSettings, "hosts" | "origin" | "origins">): string[] {
  const ofOrigins = [settings.origin, ...settings.origins].filter(origin => origin !== null).map(origin => new URL(origin).hostname);
  return [...new Set(["localhost", "127.0.0.1", "[::1]", ...settings.hosts.map(withoutPort), ...ofOrigins])];
}

/** A42: the origin set, or on this machine `http://localhost:<port>` (`https` with a certificate). */
export function originOf(settings: StartSettings, port: number): string {
  return settings.origin ?? `${settings.tls ? "https" : "http"}://localhost:${port}`;
}

/**
 * A37: `<name of the store file>-<the first 16 hex digits of the SHA-256 of its folder>.key`
 * in `$XDG_CONFIG_HOME/atom`, or `~/.config/atom` when that is not set. The folder is the
 * one the store is really in, links followed, so that two names of one folder are one key.
 */
export function defaultKeyFile(store: string, env: Environment = process.env): string {
  let folder: string;
  try {
    folder = realpathSync(dirname(store));
  } catch (error) {
    throw invalid("store", `its folder ${dirname(store)} is not there`, error);
  }
  const config = env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(env.HOME ? env.HOME : homedir(), ".config");
  const of = createHash("sha256").update(folder).digest("hex").slice(0, 16);
  return join(resolve(config), "atom", `${basename(store)}-${of}.key`);
}

/** The file of settings: JSON, an object of the names above, that its owner alone can change. */
function readFile(path: string): Partial<Record<InFile, unknown>> {
  let text: string;
  let handle: number | null = null;
  try {
    handle = openSync(path, "r");
    const stat = fstatSync(handle);
    if (!stat.isFile()) throw invalid("ATOM_SETTINGS", `${path} is not a file`);
    // A47: a file of its owner. Who else can write it could decide how Atom is reached.
    if (process.getuid && stat.uid !== process.getuid()) throw invalid("ATOM_SETTINGS", `${path} belongs to another user`);
    if ((stat.mode & 0o022) !== 0) throw invalid("ATOM_SETTINGS", `${path} can be written by others than its owner`);
    text = readFileSync(handle, "utf8");
  } catch (error) {
    if (error instanceof AtomError) throw error;
    throw invalid("ATOM_SETTINGS", `${path} cannot be read`, error);
  } finally {
    if (handle !== null) closeSync(handle);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw invalid("ATOM_SETTINGS", `${path} is not JSON`, error);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid("ATOM_SETTINGS", `${path} is not a JSON object`);
  for (const name of Object.keys(parsed)) {
    if (!(IN_FILE as readonly string[]).includes(name)) throw invalid("ATOM_SETTINGS", `${path} names ${JSON.stringify(name)}, which is not a setting a file can hold`);
  }
  return parsed as Partial<Record<InFile, unknown>>;
}

function readStore(value: unknown): string {
  if (value === undefined) throw invalid("store", "is needed: the store file, or :memory:");
  if (value === ":memory:") return value;
  return readPath(value, "store");
}

function readPath(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "" || value.includes("\0")) throw invalid(name, "is not a path");
  return resolve(value);
}

function readPort(value: unknown): number {
  if (value === undefined) return DEFAULT_PORT;
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,5}$/.test(text) || Number(text) > 65535) throw invalid("port", "is not a port: a whole number from 0 to 65535");
  return Number(text);
}

/** G18, G19, G21: a size, said in whole mebibytes. */
function mebibytes(value: unknown, name: string, unsaid: number, least: number, most: number): number {
  if (value === undefined) return unsaid * MIB;
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,7}$/.test(text) || Number(text) < least || Number(text) > most) throw invalid(name, `is not a size: a whole number of mebibytes from ${least} to ${most}`);
  return Number(text) * MIB;
}

/** F14: a whole number within its range. */
function whole(value: unknown, name: string, unsaid: number, least: number, most: number): number {
  if (value === undefined) return unsaid;
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,6}$/.test(text) || Number(text) < least || Number(text) > most) throw invalid(name, `is not a whole number from ${least} to ${most}`);
  return Number(text);
}

/** An address is written as an address, never as a name: a name could mean another machine tomorrow. */
function readAddress(value: string, name: string): string {
  if (isIP(value) === 0) throw invalid(name, `${JSON.stringify(value)} is not an IP address`);
  return value;
}

export function isLoopback(address: string): boolean {
  if (isIP(address) === 4) return address.startsWith("127.");
  if (isIP(address) === 6) {
    // An address with a zone (`fe80::1%lo0`) is no URL host, and is not the loopback either.
    try {
      return new URL(`http://[${address}]/`).hostname === "[::1]";
    } catch {
      return false;
    }
  }
  return false;
}

/** GW2: a name the gateway may answer, or `*.<name>`: lower case, without a port. */
function readGatewayHost(value: string): string {
  if (!isPattern(value)) throw invalid("gateway_hosts", `${JSON.stringify(value)} is not a name or *.<name>: labels of a-z, 0-9 and -, in lower case, without a port`);
  return value;
}

/** A name as a `Host` header carries it: lower case, with its port when it is not the default of the scheme. */
function readHost(value: string): string {
  const host = value.toLowerCase();
  let url: URL;
  try {
    url = new URL(`http://${host}/`);
  } catch {
    throw invalid("hosts", `${JSON.stringify(value)} is not a host`);
  }
  if (url.host !== host || url.username !== "" || url.password !== "") {
    throw invalid("hosts", `${JSON.stringify(value)} is not a host as Host carries it${url.host ? ` (${url.host})` : ""}`);
  }
  return host;
}

function readTls(cert: unknown, key: unknown): StartSettings["tls"] {
  if (cert === undefined && key === undefined) return null;
  if (cert === undefined || key === undefined) throw invalid(cert === undefined ? "cert" : "cert_key", "is needed with the other: a certificate goes with its key");
  const files = { cert: readPath(cert, "cert"), key: readPath(key, "cert_key") };
  for (const [name, path] of [["cert", files.cert], ["cert_key", files.key]] as const) {
    let file: boolean;
    try {
      file = statSync(path).isFile();
    } catch (error) {
      throw invalid(name, `${path} is not there`, error);
    }
    if (!file) throw invalid(name, `${path} is not a file`);
  }
  return files;
}

/** An origin as a browser sends it: a scheme, a host and a port, nothing else. Never `*` or `null` (W13). */
function readOrigin(value: unknown, name: string): string {
  if (typeof value !== "string") throw invalid(name, "is not an origin");
  if (value === "*" || value === "null") throw invalid(name, `${value} is never an origin Atom names`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(name, `${JSON.stringify(value)} is not an origin`);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== value.replace(/\/$/, "")) {
    throw invalid(name, `${JSON.stringify(value)} is not an origin: a scheme, a host and a port`);
  }
  return url.origin;
}

function readReplaced(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  if (value === "none" || /^[0-9a-f]{16}$/.test(value)) return value;
  throw invalid("ATOM_KEY_REPLACED", "is not the beginning of the store's fingerprint (16 hex digits, as the refusal shows it) or none");
}

function list(value: unknown, name: string): string[] {
  if (typeof value === "string") return value.split(",").map(item => item.trim()).filter(item => item !== "");
  if (Array.isArray(value) && value.every(item => typeof item === "string")) return value as string[];
  throw invalid(name, "is not a list: text separated by commas, or an array of text");
}

function yesOrNo(value: unknown, name: string): boolean {
  if (typeof value === "boolean") return value;
  if (value === "yes" || value === "true" || value === "1") return true;
  if (value === "no" || value === "false" || value === "0") return false;
  throw invalid(name, "is not yes or no");
}

function invalid(name: string, what: string, cause?: unknown): AtomError {
  const named = name in IN_ENVIRONMENT ? `${name} (${IN_ENVIRONMENT[name as InFile]})` : name;
  return new AtomError("settings.invalid", `${named} ${what}`, cause);
}

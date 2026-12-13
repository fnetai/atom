// GW6, GW10, GW13, F1: what an address serves, as its doc says it: the files of a version, a
// redirect, or a flow of a version that Atom runs. Read here from the doc alone; whether the entry is there, and who may get it,
// is asked where it is written and where it is served (GW9).

import type { JsonObject } from "../../../contract/model";
import { partsOf } from "../registry/files/paths";
import { readRange, type Range } from "../registry/ranges";
import { isFlowName } from "../registry/runs";
import { readVersion } from "../registry/versions";

/** GW13: where a redirect goes is at most this long. */
export const TO_BYTES = 2048;
const STATUSES = [301, 302, 307, 308] as const;
const NAME = /^(@[a-z0-9][a-z0-9._-]{0,63})\/([a-z0-9][a-z0-9._-]{0,63})$/;

/** GW10: the files of a version, below a folder of its archive. */
export interface Files {
  kind: "files";
  /** The entry, as the registry names its scope and its name (G1). */
  scope: string;
  name: string;
  /** A version (G3), served taken back or not; or a range (G14), found again at each request. */
  version: string;
  range: Range | null;
  /** Paths in the archive, in parts: the folder (none: the archive's root), and below it the index and the fallback. */
  folder: string[];
  index: string[];
  fallback: string[] | null;
}

/** GW13: where to go. */
export interface Redirect {
  kind: "redirect";
  to: string;
  status: (typeof STATUSES)[number];
  rest: boolean;
}

/** F1: the methods an address that runs a flow may take. */
export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];

/** F1: a flow of a version, run by Atom. */
export interface Flow {
  kind: "flow";
  scope: string;
  name: string;
  /** A version (G3), or a range (G14), found again at each request (F4). */
  version: string;
  range: Range | null;
  /** The flow to run: `main` when it is not said. */
  flow: string;
  /** The methods it is run with: `POST` alone when they are not said. */
  methods: readonly Method[];
}

export type Serves = Files | Redirect | Flow;

/** A `serves` that is not one: the field that is wrong. */
export interface Wrong {
  wrong: string;
}

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const wrong = (field: string): Wrong => ({ wrong: field });

/** GW6, F1: an object with one key and no more, `files`, `redirect` or `flow`, each as its rule says. */
export function readServes(value: unknown): Serves | Wrong {
  if (!isObject(value)) return wrong("serves");
  const keys = Object.keys(value);
  if (keys.length !== 1) return wrong("serves");
  if (keys[0] === "files") return readFiles(value.files);
  if (keys[0] === "redirect") return readRedirect(value.redirect);
  if (keys[0] === "flow") return readFlow(value.flow);
  return wrong("serves");
}

/** GW6: what Atom cannot read serves nothing, as if none were said. */
export function servesOf(doc: JsonObject): Serves | null {
  if (doc.serves === undefined) return null;
  const read = readServes(doc.serves);
  return "wrong" in read ? null : read;
}

/** GW10: `of` and `version`: a name, and a version or a range, `*` when it is not said. */
export function readOf(value: JsonObject, at: string): { scope: string; name: string; version: string; range: Range | null } | Wrong {
  const named = typeof value.of === "string" ? NAME.exec(value.of) : null;
  if (named === null) return wrong(`${at}.of`);
  const version = value.version === undefined ? "*" : value.version;
  if (typeof version !== "string") return wrong(`${at}.version`);
  const range = readVersion(version) !== null ? null : readRange(version);
  if (readVersion(version) === null && range === null) return wrong(`${at}.version`);
  return { scope: named[1]!, name: named[2]!, version, range };
}

/** F1: `{ of, version?, flow?, methods? }` and nothing else. */
function readFlow(value: unknown): Flow | Wrong {
  const at = "serves.flow";
  if (!isObject(value)) return wrong(at);
  if (Object.keys(value).some(key => !["of", "version", "flow", "methods"].includes(key))) return wrong(at);
  const of = readOf(value, at);
  if ("wrong" in of) return of;
  const flow = value.flow === undefined ? "main" : value.flow;
  if (!isFlowName(flow)) return wrong(`${at}.flow`);
  const methods = value.methods === undefined ? ["POST"] : value.methods;
  const each = Array.isArray(methods) && methods.length >= 1 && methods.every(method => (METHODS as readonly unknown[]).includes(method)) && new Set(methods).size === methods.length;
  if (!each) return wrong(`${at}.methods`);
  return { kind: "flow", ...of, flow, methods: methods as Method[] };
}

function readFiles(value: unknown): Files | Wrong {
  const at = "serves.files";
  if (!isObject(value)) return wrong(at);
  if (Object.keys(value).some(key => !["of", "version", "folder", "index", "fallback"].includes(key))) return wrong(at);
  const of = readOf(value, at);
  if ("wrong" in of) return of;
  // A path in the archive, as G18 says one is, without a `/` at its ends.
  const path = (said: unknown): string[] | null => (typeof said === "string" ? partsOf(said, false) : null);
  const folder = value.folder === undefined ? [] : path(value.folder);
  if (folder === null) return wrong(`${at}.folder`);
  const index = value.index === undefined ? ["index.html"] : path(value.index);
  if (index === null) return wrong(`${at}.index`);
  const fallback = value.fallback === undefined ? null : path(value.fallback);
  if (value.fallback !== undefined && fallback === null) return wrong(`${at}.fallback`);
  return { kind: "files", ...of, folder, index, fallback };
}

function readRedirect(value: unknown): Redirect | Wrong {
  const at = "serves.redirect";
  if (!isObject(value)) return wrong(at);
  if (Object.keys(value).some(key => !["to", "status", "rest"].includes(key))) return wrong(at);
  const status = value.status === undefined ? 302 : value.status;
  if (!STATUSES.includes(status as Redirect["status"])) return wrong(`${at}.status`);
  const rest = value.rest === undefined ? false : value.rest;
  if (typeof rest !== "boolean") return wrong(`${at}.rest`);
  const to = value.to;
  // What a `Location` can carry as it is: the characters `!` to `~`, and so no space, no control character and nothing past ASCII.
  if (typeof to !== "string" || to.length > TO_BYTES || !/^[\x21-\x7e]+$/.test(to) || to.includes("\\")) return wrong(`${at}.to`);
  if (!goesSomewhere(to)) return wrong(`${at}.to`);
  // With what is left of the path added, `to` is where it is added: it ends with `/`, and says no query and no `#`.
  if (rest && (!to.endsWith("/") || to.includes("?") || to.includes("#"))) return wrong(`${at}.to`);
  return { kind: "redirect", to, status: status as Redirect["status"], rest };
}

/** GW13: an address that begins with `https://` or `http://` and names a host and no user, or a path that begins with one `/` and not two. */
function goesSomewhere(to: string): boolean {
  if (to.startsWith("/")) return !to.startsWith("//");
  if (!to.startsWith("https://") && !to.startsWith("http://")) return false;
  // An address of `http` or `https` that can be read names a host: the reader takes none without one.
  if (!URL.canParse(to)) return false;
  // No user: nothing stands before an `@` where the host is named, an empty user neither.
  const named = to.slice(to.indexOf("://") + 3).split(/[/?#]/, 1)[0]!;
  return !named.includes("@");
}

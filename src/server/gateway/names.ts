// GW2, GW5: the names of the gateway. A host is named by the name requests come under; an
// address, by one part of a path. Text is judged here, and nothing is read from a store.

import { CONTROL, PART_BYTES, UNSEEN } from "../registry/files/paths";

/** GW2: a name is at most this long, and a label of it at most this long. */
export const NAME_BYTES = 253;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Labels of `a` to `z`, `0` to `9` and `-`, the last beginning with a letter: no address of a machine ends so. */
function labelsOf(name: string): string[] | null {
  if (name.length === 0 || name.length > NAME_BYTES) return null;
  const labels = name.split(".");
  if (!labels.every(label => LABEL.test(label))) return null;
  return /^[a-z]/.test(labels.at(-1)!) ? labels : null;
}

/** GW2: a name requests come under: at least two labels, lower case, without a port. */
export function isHostName(name: string): boolean {
  const labels = labelsOf(name);
  return labels !== null && labels.length >= 2;
}

/** GW2: what the start settings may say: a name, or `*.<name>` for every name that is one label more. */
export function isPattern(text: string): boolean {
  return text.startsWith("*.") ? labelsOf(text.slice(2)) !== null : isHostName(text);
}

/** A name as `Host` carries it, without its port: `[::1]:4280` is `[::1]`. */
export function withoutPort(host: string): string {
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1);
  const colon = host.lastIndexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
}

/**
 * GW3: the name a request comes under, read from its `Host` header and from nothing else:
 * in lower case, a port after a `:` left off (1 to 65535, written without a zero before
 * it). What is no such name, two names or a dot at its end among them, is null.
 */
export function nameUnder(host: string): string | null {
  const read = /^([^:]*)(?::([1-9][0-9]{0,4}))?$/.exec(host.toLowerCase());
  if (read === null || (read[2] !== undefined && Number(read[2]) > 65535)) return null;
  return isHostName(read[1]!) ? read[1]! : null;
}

/** GW2: the names the gateway may answer. */
export interface Names {
  /** Whether a host may have this name: a name, one the settings let, and none of Atom's own. */
  lets(name: string): boolean;
}

/**
 * GW2: `patterns` are what the start settings say; `own` are Atom's names, its origin's and
 * those of the origins that may read the API, each without its port: under one name pages
 * share their cookies whatever the port, so none of them is ever the gateway's.
 */
export function namesOf(patterns: readonly string[], own: readonly string[]): Names {
  const atoms = new Set(own);
  return {
    lets(name) {
      if (!isHostName(name) || atoms.has(name)) return false;
      return patterns.some(pattern => {
        if (!pattern.startsWith("*.")) return pattern === name;
        const rest = pattern.slice(1);
        return name.endsWith(rest) && !name.slice(0, -rest.length).includes(".");
      });
    },
  };
}

/**
 * GW5: one part of a path: 1 to 255 bytes in NFC, not `.` or `..`, and without `/`, `\`, a
 * control character, U+FFFD (which the platform hands on for what it could not read) or a
 * character a reader passes over.
 */
export function isPart(name: string): boolean {
  if (name === "" || name === "." || name === ".." || Buffer.byteLength(name) > PART_BYTES) return false;
  if (!name.isWellFormed() || name !== name.normalize("NFC")) return false;
  return !(name.includes("/") || name.includes("\\") || name.includes("\ufffd") || CONTROL.test(name) || UNSEEN.test(name));
}

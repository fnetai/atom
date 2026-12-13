// GW4, GW7: which atom serves a request. From the host down, each part of the path names a
// child; the deepest atom on that way that says `serves` and that the one who asks may open
// is the one that serves.

import type { Atom } from "../../../contract/model";
import type { Kernel } from "../../kernel/kernel";
import { may, type Asker } from "../asker";
import { isPart } from "./names";
import { gatewayOf, kindOf, OPEN } from "./places";
import { servesOf, type Serves } from "./serves";

/** GW4: at most this many parts of a path name addresses. */
export const PARTS_DEEP = 32;
/** GW4: at most this many atoms that say `serves` are asked whether they may be opened, the deepest first. */
export const ASKED_AT_MOST = 4;

/** The atom that serves, and what is left of the path after it. */
export interface Serving {
  atom: Atom;
  serves: Serves;
  /** What is left of the path, in parts, as the platform gives them: percent-encoded still. */
  left: string[];
  /** GW4: an atom below this one says `serves` and may not be opened: this one has nothing of its own at that path. */
  covered: boolean;
}

/** The host of a name: the atom of a host's type right under `gateway` that has it. */
export function hostNamed(kernel: Kernel, name: string): Atom | null {
  const gateway = gatewayOf(kernel);
  const host = gateway === null ? null : kernel.child(gateway.id, name);
  return host !== null && kindOf(kernel, host.type) === "host" ? host : null;
}

/** The parts of a path as the platform gives it: what stands between its `/`s, the first left off. */
export function partsOf(pathname: string): string[] {
  return pathname.slice(1).split("/");
}

/** A part, its percent-encoding taken off once, as UTF-8; null for what is not. */
export function read(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/**
 * GW4: the atoms on the way of a path, the host first: each part names a child that is of an
 * address's type. `missed` says that a part which could be a name named no address.
 */
export function wayOf(kernel: Kernel, host: Atom, parts: readonly string[]): { way: Atom[]; missed: boolean } {
  const way = [host];
  for (const part of parts.slice(0, PARTS_DEEP)) {
    const name = read(part);
    // GW5: what is no part of a path names no child, and the way ends above it.
    if (name === null || !isPart(name)) break;
    const child = kernel.child(way.at(-1)!.id, name);
    if (child === null || kindOf(kernel, child.type) !== "address") return { way, missed: true };
    way.push(child);
  }
  return { way, missed: false };
}

/**
 * GW4, GW7: the deepest atom on the way that says `serves` and that the one who asks may
 * open. One that says none hides nothing; one that says it and may not be opened covers
 * its path: what is above is asked as if it had nothing of its own there.
 */
export function servingOf(kernel: Kernel, asker: Asker, host: Atom, parts: readonly string[]): Serving | null {
  const { way, missed } = wayOf(kernel, host, parts);
  let covered = false;
  let asked = 0;
  // Where the way ends at what serves nothing, a name nobody made or an atom that says no `serves`, a permission
  // is asked of the atom it ended at, and counted, as it is of an address that may not be opened: neither the
  // number asked nor where the bound falls tells them apart.
  const last = way.at(-1)!;
  if (missed || servesOf(last.doc) === null) {
    unopened(kernel, asker, last);
    asked++;
  }
  for (let depth = way.length - 1; depth >= 0; depth--) {
    const atom = way[depth]!;
    const serves = servesOf(atom.doc);
    if (serves === null) continue;
    // What one request makes Atom ask is bounded: past the deepest few that may not be opened, nothing serves.
    if (asked >= ASKED_AT_MOST) return null;
    asked++;
    if (may(kernel, asker, OPEN, atom.id)) return { atom, serves, left: parts.slice(depth), covered };
    covered = true;
  }
  return null;
}

/** GW4: what is not there costs what may not be opened costs: a permission asked, whose answer is not used. */
export function unopened(kernel: Kernel, asker: Asker, above: Atom): void {
  may(kernel, asker, OPEN, above.id);
}

// GW4, GW7: which atom serves a request. From the host down, each part of the path names a
// child; the deepest atom on that way that says `serves` and that the one who asks may open
// is the one that serves.

import type { Atom } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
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
export async function hostNamed(kernel: KernelReader, name: string): Promise<Atom | null> {
  const gateway = await gatewayOf(kernel);
  const host = gateway === null ? null : await kernel.child(gateway.id, name);
  return host !== null && (await kindOf(kernel, host.type)) === "host" ? host : null;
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
export async function wayOf(kernel: KernelReader, host: Atom, parts: readonly string[]): Promise<{ way: Atom[]; missed: boolean }> {
  const way = [host];
  for (const part of parts.slice(0, PARTS_DEEP)) {
    const name = read(part);
    // GW5: what is no part of a path names no child, and the way ends above it.
    if (name === null || !isPart(name)) break;
    const child = await kernel.child(way.at(-1)!.id, name);
    if (child === null || (await kindOf(kernel, child.type)) !== "address") return { way, missed: true };
    way.push(child);
  }
  return { way, missed: false };
}

/**
 * GW4, GW7: the deepest atom on the way that says `serves` and that the one who asks may
 * open. One that says none hides nothing; one that says it and may not be opened covers
 * its path: what is above is asked as if it had nothing of its own there. `host` is null
 * where no host has the name.
 */
export function servingOf(kernel: KernelReader, asker: Asker, gateway: Atom, host: Atom | null, parts: readonly string[]): Promise<Serving | null> {
  return deepest(kernel, gateway, host, parts, atom => may(kernel, asker, OPEN, atom.id));
}

/** How many permissions a path is asked: one for the host and one for each part that could name an address, `ASKED_AT_MOST` at most. */
export function askedOf(parts: readonly string[]): number {
  let names = 0;
  for (const part of parts.slice(0, PARTS_DEEP)) {
    const name = read(part);
    if (name === null || !isPart(name)) break;
    names++;
  }
  return Math.min(ASKED_AT_MOST, names + 1);
}

/**
 * The deepest atom on the way that says `serves` and that `allows`: who may open it, for a
 * request under a host (GW4); who may get it, for `served` (GW14). How many are asked is
 * said by the path alone (`askedOf`): the deepest that say `serves` first; where the way
 * ends at what serves nothing, a name nobody made or an atom that says no `serves`, one is
 * asked of the atom it ended at, as it would be of an address that is not allowed; and what
 * is then left of that number is asked of the host, or of `gateway` where there is no host.
 * So neither how many are asked, nor where they end, tells what is there from what is not.
 */
export async function deepest(
  kernel: KernelReader,
  gateway: Atom,
  host: Atom | null,
  parts: readonly string[],
  allows: (atom: Atom) => boolean | Promise<boolean>,
): Promise<Serving | null> {
  const most = askedOf(parts);
  let asked = 0;
  const found = host === null ? null : await among(kernel, host, parts, most, atom => (asked++, allows(atom)));
  for (; asked < most; asked++) await allows(host ?? gateway);
  return found;
}

async function among(
  kernel: KernelReader,
  host: Atom,
  parts: readonly string[],
  most: number,
  allows: (atom: Atom) => boolean | Promise<boolean>,
): Promise<Serving | null> {
  const { way, missed } = await wayOf(kernel, host, parts);
  let covered = false;
  let asked = 0;
  const last = way.at(-1)!;
  if (missed || servesOf(last.doc) === null) {
    await allows(last);
    asked++;
  }
  for (let depth = way.length - 1; depth >= 0; depth--) {
    const atom = way[depth]!;
    const serves = servesOf(atom.doc);
    if (serves === null) continue;
    // What one request makes Atom ask is bounded: past the deepest few that are not allowed, nothing serves.
    if (asked >= most) return null;
    asked++;
    if (await allows(atom)) return { atom, serves, left: parts.slice(depth), covered };
    covered = true;
  }
  return null;
}

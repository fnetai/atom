// GW9, GW10: which archive an address that serves files gives now, and which file of it a
// path names. Read from the store at every request: who last wrote the address has to be
// able to get the entry still, and a range is found again each time.

import { authorOf } from "../agents/seen";
import type { Atom } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { heldBy, marked, REGISTRY } from "../registry/places";
import { satisfies } from "../registry/ranges";
import { isPart } from "./names";
import type { Files } from "./serves";
import type { Opened } from "./unpacked";
import { read } from "./walk";

const USER = "atom.user";

/** Why an address that serves files gives nothing now (GW14). */
export type Nothing = "writer" | "version" | "archive";

/** The archive an address gives now, and of which version. */
export interface Given {
  digest: string;
  version: string;
}

/**
 * GW9: the user the atom says wrote it last, as that user is now: one that is there, is not
 * off, and may get the entry. GW10: a version is given taken back or not; a range gives the
 * highest that satisfies it and is neither taken back nor withdrawn. A version without an
 * archive, and a withdrawn one, gives nothing.
 */
export async function givenBy(kernel: KernelReader, atom: Atom, serves: Files): Promise<Given | { nothing: Nothing }> {
  // AG12: an address an agent wrote last gives no authority.
  const author = authorOf(atom);
  const writer = author === null ? null : await kernel.get(author);
  const registry = await kernel.byUrn(REGISTRY);
  const scope = registry === null ? null : await kernel.child(registry.id, serves.scope);
  const entry = scope === null ? null : await kernel.child(scope.id, serves.name);
  if (writer === null || writer.type !== USER || writer.doc.off === true || entry === null || !(await kernel.can(writer.id, "atom.get", entry.id))) return { nothing: "writer" };
  let name: string | undefined = serves.version;
  if (serves.range !== null) {
    const range = serves.range;
    const held = await heldBy(kernel, entry.id);
    name = held.versions.find(({ name, version }) => satisfies(version, range) && !held.yanked.has(name) && !held.withdrawn.has(name))?.name;
  }
  const version = name === undefined ? null : await kernel.child(entry.id, name);
  if (version === null) return { nothing: "version" };
  const digest = ((version.doc.files ?? {}) as Record<string, { digest?: unknown }>).build?.digest;
  if (typeof digest !== "string" || (await marked(kernel, entry.id, "withdrawn", version.name))) return { nothing: "archive" };
  return { digest, version: version.name };
}

/** What a path names below the folder: a file to answer; a folder asked without its `/`; or nothing. */
export type Named = { file: string } | { slash: true } | null;

/**
 * GW10: what is left of the request's path, each part read as GW5 says, is looked for below
 * `folder`, among the archive's own paths: what is no path of an archive (G18) is none of them. A file there is answered; a folder there
 * (the folder itself when nothing is left) answers its `index` when the path ends with `/`,
 * and asks for the `/` when it does not; anything else, and a path that an address below
 * covers, answers `fallback` when one is said and is a file.
 */
export function namedBy(opened: Opened, serves: Files, left: readonly string[], covered: boolean): Named {
  const fallback = serves.fallback === null ? null : [...serves.folder, ...serves.fallback].join("/");
  const otherwise: Named = fallback !== null && opened.files.has(fallback) ? { file: fallback } : null;
  if (covered) return otherwise;
  const ends = left.length > 0 && left.at(-1) === "";
  const names = (ends ? left.slice(0, -1) : left).map(read);
  if (names.some(name => name === null || !isPart(name))) return otherwise;
  const whole = [...serves.folder, ...(names as string[])];
  const path = whole.join("/");
  if (!ends && names.length > 0 && opened.files.has(path)) return { file: path };
  if (whole.length === 0 || opened.folders.has(path)) {
    if (!ends) return { slash: true };
    const index = [...whole, ...serves.index].join("/");
    if (opened.files.has(index)) return { file: index };
  }
  return otherwise;
}

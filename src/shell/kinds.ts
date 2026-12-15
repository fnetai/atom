// UX10: the kind of an atom, as the shell draws it: a folder or a document. One list, here,
// until a type says its own sign (UX6). A root of the seed holds atoms: a folder too.

import type { AtomSeen } from "./state";

/** The urns of the roots the seed makes, which Atoms' first level puts under System (UX9). */
export const SEED_ROOTS = ["userdirs", "system", "gateway", "registry", "triggers"];

/** The type of a user's directory, and of the folder of the directories. */
export const DIRECTORY = "atom.user.directory";

const FOLDERS = new Set(["atom.folder", DIRECTORY, "gateway", "registry", "triggers"]);

/** Whether the shell draws `atom` as a folder: a list, with a chevron, a column of its own. */
export function isFolder(atom: AtomSeen): boolean {
  return FOLDERS.has(atom.type) || atom.type.endsWith(".folder") || (atom.urn !== undefined && atom.urn !== null && SEED_ROOTS.includes(atom.urn));
}

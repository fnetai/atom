// UX9, W15, SC10: a user's own directory: the atom of type `atom.user.directory` directly under
// `user.directories`, named by the user's id, made with the user (A48). Found by its type, its
// place and its name together: a folder of another type put in its place, or one of that type
// anywhere else, is no one's directory.

import type { Atom, Id } from "../../contract/model";
import type { KernelReader } from "../kernel/kernel";

export const DIRECTORY = "atom.user.directory";

/** The user's own directory, or null where they have none (the guest; one put away, A49). */
export async function directoryOf(kernel: KernelReader, user: Id): Promise<Atom | null> {
  const directories = await kernel.byUrn("userdirs");
  if (directories === null) return null;
  const own = await kernel.child(directories.id, user);
  return own !== null && own.type === DIRECTORY ? own : null;
}

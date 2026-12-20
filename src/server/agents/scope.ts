// AG2, AG5: what an agent's key may do is what the key, the agent and its owner allow together.
// The owner is asked at every call by the kernel (`asker.user` is the owner); the key and the
// agent are one scope (A33), made at every call from both as they are then.

import type { Atom, Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Scope } from "../asker";
import { namedBy } from "./kept";

/**
 * AG2, AG5: the scope of an agent's key, asked as the agent: the permissions both name, and the
 * atoms both reach. Where both name atoms, what lies at or below an atom of each: a key's atom
 * below an agent's, or an agent's below a key's. An agent narrowed after its key was made
 * narrows the key at once.
 */
export async function agentScope(kernel: KernelReader, key: Atom, agent: Atom): Promise<Scope> {
  const keyPermissions = Array.isArray(key.doc.permissions) ? key.doc.permissions.map(String) : [];
  const keyAtoms = Array.isArray(key.doc.atoms) ? key.doc.atoms.map(String) : null;
  return intersectScope(kernel, { token: key.id, permissions: keyPermissions, atoms: keyAtoms }, agent);
}

/**
 * AG2, AG10: intersect a submitting key's scope with an agent's CURRENT permissions and atoms.
 * Used both at request time (`agentScope`) and when replaying a held call on allow (`AG10`).
 */
export async function intersectScope(
  kernel: KernelReader,
  keyScope: { token: Id; permissions: readonly string[]; atoms: readonly Id[] | null },
  agent: Atom,
): Promise<Scope> {
  const named = namedBy(agent);
  const permissions = keyScope.permissions.filter(permission => named.permissions.includes(permission));
  return { token: keyScope.token, permissions, atoms: await bothReach(kernel, keyScope.atoms === null ? null : [...keyScope.atoms], named.atoms) };
}

/** The atoms at or below an atom of each list (null: everything). An atom that is not there any more reaches nothing. */
async function bothReach(kernel: KernelReader, one: Id[] | null, other: Id[] | null): Promise<Id[] | null> {
  if (one === null) return other;
  if (other === null) return one;
  const paths = async (ids: Id[]) => {
    const found: Atom[] = [];
    for (const id of ids) {
      const atom = await kernel.get(id);
      if (atom !== null) found.push(atom);
    }
    return found;
  };
  const [ones, others] = [await paths(one), await paths(other)];
  const under = (atom: Atom, above: Atom[]) => above.some(top => atom.path.includes(top.id));
  const reached = new Set<Id>();
  for (const atom of ones) if (under(atom, others)) reached.add(atom.id);
  for (const atom of others) if (under(atom, ones)) reached.add(atom.id);
  return [...reached];
}

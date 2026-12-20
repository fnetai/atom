// AG1, AG2, AG4: what a request says an agent is: its name and description, the permissions and
// atoms it names, and until when it works. Asked as AG2 asks it, of its owner as the owner is now.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { type Asker, may } from "../asker";
import { readable } from "../atoms";
import { isPlainText } from "../runs/ask-schema";
import { DAY } from "../store/folders";
import { type Hold, holdsInput } from "./holds";
import { AGENT_PERMISSIONS, NEW_HOLDS, UNTIL_DAYS, untilAtMost } from "./kept";

/** A33, AG2: as many atoms as a token may name. */
export const AGENT_ATOMS_AT_MOST = 100;

/** What an agent says of itself and names (AG1, AG2). */
export interface AgentSpec {
  label: string;
  description: string | null;
  permissions: string[];
  atoms: Id[] | null;
  /** AG7: hold rules (defaults to `NEW_HOLDS` when omitted on create). */
  holds?: Hold[];
  /** AG1: the time it works until, in milliseconds. */
  until: number;
}

/** AG1: a name of 1 to 64 code points, AS1's plain text. */
export function nameOf(value: unknown): string {
  if (!isPlainText(value, 1, 64)) throw new AtomError("input.invalid", "name: 1 to 64 characters of plain text");
  return value;
}

/** AG1: a description of up to 300 code points, AS1's plain text; null or nothing for none. */
export function descriptionOf(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (!isPlainText(value, 1, 300)) throw new AtomError("input.invalid", "description: up to 300 characters of plain text");
  return value;
}

/**
 * AG2: the permissions an agent names: only those of AGENT_PERMISSIONS. Another permission that
 * exists is `403 permission.denied` naming it; one that does not, `400 permission.unknown`.
 */
export async function permissionsOf(kernel: KernelReader, value: unknown): Promise<string[]> {
  if (!Array.isArray(value) || value.length === 0 || value.length > AGENT_PERMISSIONS.length) {
    throw new AtomError("input.invalid", `permissions: a list of 1 to ${AGENT_PERMISSIONS.length} names`);
  }
  const named = [...new Set(value)];
  for (const permission of named) {
    if (typeof permission !== "string") throw new AtomError("input.invalid", "permissions: a list of names");
  }
  for (const permission of named as string[]) {
    if ((AGENT_PERMISSIONS as readonly string[]).includes(permission)) continue;
    const exists = (await kernel.byUrn(`permission/${permission}`))?.type === "atom.permission";
    throw new AtomError(exists ? "permission.denied" : "permission.unknown", permission);
  }
  return named as string[];
}

/** A33, AG2: the atoms named (null: none), each one the owner may read; else `404 atom.not_found` (W3). */
export async function atomsOf(kernel: KernelReader, owner: Asker, value: unknown): Promise<Atom[] | null> {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > AGENT_ATOMS_AT_MOST) {
    throw new AtomError("input.invalid", `atoms: a list of 1 to ${AGENT_ATOMS_AT_MOST} ids`);
  }
  const found: Atom[] = [];
  for (const id of [...new Set(value)]) {
    if (typeof id !== "string") throw new AtomError("input.invalid", "atoms: a list of ids");
    const atom = await readable(kernel, owner, await kernel.get(id));
    if (atom === null) throw new AtomError("atom.not_found");
    found.push(atom);
  }
  return found;
}

/** AG1: `until`, a time after now and no later than `most`; `unless` when nothing is said. */
export function untilOf(value: unknown, now: number, most: number, unless: number): number {
  if (value === undefined) return unless;
  const at = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at) || at <= now || at > most) throw new AtomError("input.invalid", "until: a time after now, at most 365 days after the agent was made or last widened");
  return at;
}

/** AG2: when an agent names atoms, its owner holds each permission it names on each of them, now. */
export async function ownerHolds(kernel: KernelReader, owner: Asker, permissions: readonly string[], atoms: readonly Atom[] | null): Promise<void> {
  if (atoms === null) return;
  for (const atom of atoms) {
    for (const permission of permissions) {
      if (!(await may(kernel, owner, permission, atom.id))) {
        throw new AtomError("permission.denied", atom.system && permission.startsWith("atom.") ? `system.${permission.slice(5)}` : permission);
      }
    }
  }
}

/** AG1, AG2: a new agent as the body says it, asked of its owner. */
export async function newAgentSpec(kernel: KernelReader, owner: Asker, body: JsonObject, now: number): Promise<AgentSpec> {
  const label = nameOf(body.name);
  const description = descriptionOf(body.description);
  const permissions = await permissionsOf(kernel, body.permissions);
  const atoms = await atomsOf(kernel, owner, body.atoms);
  const holds = body.holds === undefined ? (NEW_HOLDS as unknown as Hold[]) : await holdsInput(kernel, owner, body.holds);
  const until = untilOf(body.until, now, untilAtMost(now), now + UNTIL_DAYS * DAY);
  await ownerHolds(kernel, owner, permissions, atoms);
  return { label, description, permissions, atoms: atoms === null ? null : atoms.map(atom => atom.id), holds, until };
}

/** AG4: whether `wider` names something `narrower` does not: a permission, an atom outside its atoms, or all atoms where it names some. */
export async function widens(kernel: KernelReader, was: { permissions: readonly string[]; atoms: readonly Id[] | null }, now: { permissions: readonly string[]; atoms: readonly Id[] | null }): Promise<boolean> {
  if (now.permissions.some(permission => !was.permissions.includes(permission))) return true;
  if (was.atoms === null) return false;
  if (now.atoms === null) return true;
  for (const id of now.atoms) {
    const atom = await kernel.get(id);
    if (atom === null || !was.atoms.some(top => atom.path.includes(top))) return true;
  }
  return false;
}

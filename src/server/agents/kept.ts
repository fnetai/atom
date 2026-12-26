// How Atom keeps an agent (AG1, the-agents.md): an atom of type `atom.agent` at
// `agents/<owner's id>/<agent's id>`, in a secret folder (W14) that no request about atoms
// reaches. Atom takes for an agent only an atom of that type in that place.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { compareNamesWithId } from "../../shared/sort-key";
import { DAY, iso, USER } from "../store/folders";

export const AGENT = "atom.agent";
/** The folder of one owner's agents, under `agents`: named by the owner's id. */
export const AGENT_FOLDER = "agent.owner";

/** AG1, AG17: a person has at most this many agents. */
export const AGENTS_AT_MOST = 32;
/** AG1: an agent works until at most this many days after it was made or last widened; 90 unless said (What people see). */
export const UNTIL_DAYS_AT_MOST = 365;
export const UNTIL_DAYS = 90;

/** AG2: the permissions an agent may name: about atoms, and opening addresses. */
export const AGENT_PERMISSIONS = ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "system.get", "system.list", "address.open"] as const;

/**
 * AG7: the hold rules a new agent holds. Kept with it from the start, so that the part that
 * asks them (held calls, Part 2 of the-agents.md) finds them; nothing asks them yet.
 */
export const NEW_HOLDS: JsonObject[] = [{ action: "delete" }, { action: "move" }, { action: "run" }, { action: "create", outside: true }, { action: "update", outside: true }];

/** The folder of an owner's agents, made when it is first needed. */
export async function ownerFolderOf(kernel: KernelReader, owner: Id): Promise<Atom | null>;
export async function ownerFolderOf(kernel: KernelWriter, owner: Id, make: true): Promise<Atom>;
export async function ownerFolderOf(kernel: KernelReader | KernelWriter, owner: Id, make = false): Promise<Atom | null> {
  const agents = await kernel.byUrn("agents");
  if (agents === null) {
    if (!make) return null;
    throw new AtomError("store.failed", "the store has no agents");
  }
  const folder = await kernel.child(agents.id, owner);
  if (folder !== null) return folder.type === AGENT_FOLDER ? folder : null;
  if (!make) return null;
  return (kernel as KernelWriter).create({ parent_id: agents.id, doc: { name: owner, type: AGENT_FOLDER } });
}

/** AG1: every agent of an owner, ordered by label (H14, breaking ties by id). */
export async function agentsOf(kernel: KernelReader, owner: Id): Promise<Atom[]> {
  const folder = await ownerFolderOf(kernel, owner);
  if (folder === null) return [];
  const found: Atom[] = [];
  let after: string | undefined;
  do {
    const page = await kernel.children(folder.id, { limit: 1000, after });
    found.push(...page.atoms.filter(atom => atom.type === AGENT && atom.name === atom.id));
    after = page.next ?? undefined;
  } while (after !== undefined);
  found.sort((a, b) =>
    compareNamesWithId(
      { name: typeof a.doc.label === "string" ? a.doc.label : a.id, id: a.id },
      { name: typeof b.doc.label === "string" ? b.doc.label : b.id, id: b.id },
    ),
  );
  return found;
}

/**
 * AG1: the agent of this id, with its owner: only an atom of `atom.agent` named by its own id,
 * in the folder of a user that is there, under `agents`. Else null.
 */
export async function agentOf(kernel: KernelReader, id: Id): Promise<{ agent: Atom; owner: Atom } | null> {
  const agent = await kernel.get(id);
  if (agent === null || agent.type !== AGENT || agent.name !== agent.id || agent.parent_id === null) return null;
  const folder = await kernel.get(agent.parent_id);
  const agents = await kernel.byUrn("agents");
  if (folder === null || agents === null || folder.type !== AGENT_FOLDER || folder.parent_id !== agents.id) return null;
  const owner = await kernel.get(folder.name);
  if (owner === null || owner.type !== USER || owner.parent_id !== (await kernel.byUrn("users"))?.id) return null;
  return { agent, owner };
}

/** AG11: when an agent stopped: when it was stopped, or when its `until` passed; null while it works. */
export function stoppedAt(agent: Atom, now = Date.now()): number | null {
  const stopped = agent.doc.stopped;
  if (typeof stopped === "object" && stopped !== null && !Array.isArray(stopped) && typeof stopped.at === "string") return Date.parse(stopped.at);
  const until = Date.parse(String(agent.doc.until));
  return Number.isNaN(until) || now >= until ? (Number.isNaN(until) ? now : until) : null;
}

/** AG2: what an agent names: its permissions, and its atoms (null: it names none). */
export function namedBy(agent: Atom): { permissions: string[]; atoms: Id[] | null } {
  const { permissions, atoms } = agent.doc;
  return {
    permissions: Array.isArray(permissions) ? permissions.map(String) : [],
    atoms: Array.isArray(atoms) ? atoms.map(String) : null,
  };
}

/** AG1: when an agent made now, or widened now, works until at the latest. */
export function untilAtMost(now: number): number {
  return now + UNTIL_DAYS_AT_MOST * DAY;
}

/** AG1, AG4, AG7: an agent as its owner and the administrators are told of it. */
export function shownAgent(agent: Atom, now = Date.now()) {
  const { label, description, permissions, atoms, holds, until, made } = agent.doc;
  const stopped = stoppedAt(agent, now);
  return {
    id: agent.id,
    name: label,
    description: description ?? null,
    permissions,
    atoms,
    holds: Array.isArray(holds) ? holds : NEW_HOLDS,
    until,
    made,
    stopped: stopped === null ? null : iso(stopped),
  };
}

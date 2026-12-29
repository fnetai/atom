// AG11: stopping an agent ends it at once. Its keys end for good; an open stream of one closes
// by the same check (`tokenStandsById`); starting it again gives it no key. What stops an
// agent: its owner or an administrator, its owner switched off, its `until` passing (by nobody).

import { type Atom, type Id } from "../../../contract/model";
import type { KernelWriter } from "../../kernel/kernel";
import { iso } from "../store/folders";
import { endToken, type FoundToken, keysOf } from "../store/tokens";
import { endWaitingOnAgentStop } from "./held";
import { agentsOf, ownerFolderOf, stoppedAt } from "./kept";

/** AG11: why an agent stopped, as its keys say they ended. */
export type Why = "stopped by its owner" | "stopped by an administrator" | "its owner was switched off" | "its time ended";

/**
 * AG11: the agent stops, every key of it ends for good, and its waiting held calls end `not_allowed`
 * written by who stopped it (`by`; null: nobody, when its `until` passed) in the same transaction.
 * An allow already done stands. Returns whether it stopped now: one stopped already is left as it was.
 */
export async function stopAgent(kernel: KernelWriter, agent: Atom, owner: Id, by: Id | null, why: Why, now = Date.now()): Promise<boolean> {
  const written = typeof agent.doc.stopped === "object" && agent.doc.stopped !== null;
  if (!written) {
    // A lapsed agent is written as stopped when it lapsed, as a token past its end is (A32).
    const at = stoppedAt(agent, now) ?? now;
    await kernel.update(agent.id, { doc: { ...agent.doc, stopped: { at: iso(at), by, why } } }, by ?? undefined);
  }
  for (const key of await keysOf(kernel, owner, agent.id)) await endToken(kernel, key, why, by ?? undefined);
  await endWaitingOnAgentStop(kernel, agent.id, owner, by, now);
  return !written;
}

/** AG11: every agent of an owner stops; how many stopped now. */
export async function stopAllOf(kernel: KernelWriter, owner: Id, by: Id | null, why: Why, now = Date.now()): Promise<number> {
  let stopped = 0;
  for (const agent of await agentsOf(kernel, owner)) if (await stopAgent(kernel, agent, owner, by, why, now)) stopped++;
  return stopped;
}

/** AG11, AG13, A4: a removed user's agents go with it, with their keys (its tokens go with it), their held calls, and their trail/read counts. */
export async function forgetAgentsOf(kernel: KernelWriter, owner: Id): Promise<void> {
  const folder = await ownerFolderOf(kernel, owner);
  if (folder !== null) await kernel.remove(folder.id);
  const held = await kernel.byUrn("held");
  const own = held === null ? null : await kernel.child(held.id, owner);
  if (own !== null) await kernel.remove(own.id);
  await kernel.deleteAgentTrailAndReads({ ownerId: owner });
}

/**
 * A4, A32, AG11: what is written of a token found ended that was not yet written so: a token of
 * a user switched off ends; the agent of a key whose `until` passed stops, by nobody, with all its keys.
 */
export async function endFound(kernel: KernelWriter, found: FoundToken & { state: "ended" }, now = Date.now()): Promise<void> {
  if (found.lapsed !== undefined) {
    const lapsed = found.lapsed;
    // The agent as it is now: what its owner changed since the call was read stays.
    await kernel.transaction(async tx => {
      const agent = await tx.get(lapsed.id);
      const folder = agent === null || agent.parent_id === null ? null : await tx.get(agent.parent_id);
      if (agent !== null && folder !== null && stoppedAt(agent, now) !== null) await stopAgent(tx, agent, folder.name, null, "its time ended", now);
    });
    return;
  }
  const off = found.token;
  if (off !== undefined) await kernel.transaction(tx => endToken(tx, off, "switched off"));
}

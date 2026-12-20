// AG13, R12: `POST /api/v1/me/agents/:id/changes/:changeId/put-back` — restores an atom to the
// state recorded right before an agent's update (`was_doc`, `was_config`, `was_urn`).
// Owner session only (no fresh proof, CSRF guard + pre-auth `Origin: null` refusal). Refuses
// with HTTP `409 { error: "atom.changed" }` whenever anyone other than that agent changed the
// atom since (exact check via `agent_trail`, independent of `C6` 100k `change` pruning).

import { AtomError, type Atom, type JsonObject } from "../../../contract/model";
import type { AgentTrailEntry, KernelReader } from "../../kernel/kernel";
import { readable, shownTo } from "../atoms";
import { changing, updateAtom } from "../changes";
import type { Gateway } from "../gateway/written";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { withSession } from "../yours/shared";
import { ownAgent } from "./agents";

const CHANGE_ID_RE = /^[1-9]\d{0,15}$/;

/**
 * AG13, R12: true iff `entry` is a restorable `updated` trail row on `live` and nobody other
 * than `entry.agentId` has changed `live` since `entry.revision`.
 */
export async function canPutBackTrailEntry(
  kernel: KernelReader,
  entry: AgentTrailEntry,
  live: Atom,
): Promise<boolean> {
  if (entry.kind !== "updated" || entry.wasDoc === null || entry.revision === null) return false;
  if (live.revision < entry.revision) return false;
  if (live.revision === entry.revision) return true;
  if (live.updated_via !== entry.agentId) return false;
  const newerBySameAgent = await kernel.countAgentTrailRevisions(entry.agentId, entry.atomId, entry.revision, live.revision);
  return newerBySameAgent === live.revision - entry.revision;
}

/**
 * AG13: `POST /api/v1/me/agents/:id/changes/:changeId/put-back`.
 * Restores `was_doc`, `was_config`, and `was_urn` through `updateAtom` as the owner's session
 * (full W2/W3/T8/W18/R12 checks). Returns `409 { error: "atom.changed" }` on conflict.
 */
export const putBackAgentChange = (
  gate: Gate,
  gateway: Gateway,
  clock: () => number = () => Date.now(),
): Handler => async (req, { id, changeId }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);

  if (changeId === undefined || !CHANGE_ID_RE.test(changeId)) {
    throw new AtomError("atom.not_found");
  }
  const seq = Number(changeId);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new AtomError("atom.not_found");
  }

  let conflict = false;
  const res = await changing(kernel, asker, async tx => {
    const agent = await ownAgent(tx, asker, id!);
    const now = clock();
    const entry = await tx.getAgentTrailEntry(agent.id, seq, now);
    if (entry === null) throw new AtomError("atom.not_found");
    if (entry.kind !== "updated" || entry.wasDoc === null || entry.revision === null) {
      throw new AtomError("input.invalid", "only an update can be put back");
    }

    const live = await readable(tx, asker, await tx.get(entry.atomId));
    if (live === null) throw new AtomError("atom.not_found");

    if (!(await canPutBackTrailEntry(tx, entry, live))) {
      conflict = true;
      return answer({ error: "atom.changed" }, 409);
    }

    let restoredDoc: JsonObject;
    let restoredConfig: JsonObject | null;
    try {
      restoredDoc = JSON.parse(entry.wasDoc) as JsonObject;
      restoredConfig = entry.wasConfig === null ? null : (JSON.parse(entry.wasConfig) as JsonObject);
    } catch {
      throw new AtomError("store.failed", "agent_trail snapshot is malformed");
    }

    try {
      const updated = await updateAtom(
        tx,
        asker,
        gateway,
        live.id,
        { doc: restoredDoc, config: restoredConfig, ...(entry.wasUrn !== live.urn ? { urn: entry.wasUrn } : {}) },
        live.revision,
      );
      if ("status" in updated) throw new AtomError("store.failed", "owner put-back must not hold");
      return await shownTo(tx, asker, updated);
    } catch (error) {
      if (error instanceof AtomError && error.code === "atom.changed") {
        conflict = true;
        return answer({ error: "atom.changed" }, 409);
      }
      throw error;
    }
  });

  if (conflict) return answer({ error: "atom.changed" }, 409);
  return res;
};

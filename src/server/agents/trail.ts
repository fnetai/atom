// AG13: records what an agent writes in `agent_trail` inside the same store transaction as the
// write (covers REST API, MCP, and held-call allow). Defense-in-depth refuses any atom whose
// path intersects `SECRET_FOLDERS` (even though AG3/MC8 already forbid agents from touching them).

import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { AgentTrailKind, AgentTrailLimits, KernelWriter } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { SECRET_FOLDERS } from "../atoms";
import { iso } from "../store/folders";

export interface TrailContext {
  now?: number;
  limits?: AgentTrailLimits;
}

export interface AgentWriteRecord {
  kind: AgentTrailKind;
  atomId: Id;
  revision: number;
  name: string;
  type: string;
  parentId: Id | null;
  wasDoc?: JsonObject | null;
  wasConfig?: JsonObject | null;
  wasUrn?: string | null;
  fromParent?: Id | null;
  atoms?: number | null;
  atomPath: readonly Id[];
  parentPath?: readonly Id[] | null;
}

/**
 * AG13: writes one `agent_trail` row for an agent write (direct or via held-call allow).
 * No-op when `asker.agent === undefined`. Refuses `409 agent.trail_full` when the owner's
 * 30-day trail is at its count or byte cap (rolling back the surrounding transaction or savepoint).
 */
export async function recordAgentWrite(
  tx: KernelWriter,
  asker: Asker,
  entry: AgentWriteRecord,
  trail?: TrailContext,
): Promise<void> {
  if (asker.agent === undefined) return;

  // Defense-in-depth (AG3, W14): never record any atom inside a secret folder in `agent_trail`.
  const secretIds = new Set<Id>();
  for (const urn of SECRET_FOLDERS) {
    const place = await tx.placeByUrn(urn);
    if (place !== null) secretIds.add(place.id);
  }
  for (const id of entry.atomPath) {
    if (secretIds.has(id)) throw new AtomError("permission.denied", "atom.edit");
  }
  if (entry.parentPath !== undefined && entry.parentPath !== null) {
    for (const id of entry.parentPath) {
      if (secretIds.has(id)) throw new AtomError("permission.denied", "atom.edit");
    }
  }

  const atMs = trail?.now ?? Date.now();
  await tx.recordAgentTrail(
    {
      agentId: asker.agent.id,
      ownerId: asker.agent.owner,
      allowedBy: asker.agent.allowed_by ?? null,
      atMs,
      at: iso(atMs),
      kind: entry.kind,
      atomId: entry.atomId,
      revision: entry.revision,
      name: entry.name,
      type: entry.type,
      parentId: entry.parentId,
      wasDoc: entry.wasDoc !== undefined && entry.wasDoc !== null ? JSON.stringify(entry.wasDoc) : null,
      wasConfig: entry.wasConfig !== undefined && entry.wasConfig !== null ? JSON.stringify(entry.wasConfig) : null,
      wasUrn: entry.wasUrn ?? null,
      fromParent: entry.fromParent ?? null,
      atoms: entry.atoms ?? null,
    },
    trail?.limits,
  );
}

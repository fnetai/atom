// AG11, AG4: stopping agents over the API. The owner stops one agent or all of theirs, an
// administrator stops anyone's; each with a session and no proof. Starting an agent again is
// its owner's, with fresh proof, and gives it no key. An administrator sees every agent.

import { AtomError, type JsonObject } from "../../../contract/model";
import { isActiveAdministrator } from "../activity/access";
import { writingAs } from "../asker";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { DAY, iso } from "../store/folders";
import { proven } from "../yours/proof";
import { withSession } from "../yours/shared";
import { lastUsed, ownAgent, stoppedIfLapsed } from "./agents";
import { agentOf, agentsOf, shownAgent, stoppedAt, UNTIL_DAYS_AT_MOST } from "./kept";
import { untilOf } from "./spec";
import { stopAgent, stopAllOf } from "./stop";

/** AG11: `POST /api/v1/me/agents/:id/stop`, one's agent stopped: its keys end for good. */
export const stopOwnAgent = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const agent = await writingAs(kernel, asker, async tx => {
    const agent = await ownAgent(tx, asker, id!);
    await stopAgent(tx, agent, asker.user, asker.user, "stopped by its owner");
    return (await tx.get(agent.id))!;
  });
  return answer(shownAgent(agent));
};

/** AG11: `POST /api/v1/me/agents/stop`, every one of one's agents stopped, in one request. */
export const stopOwnAgents = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const stopped = await writingAs(kernel, asker, tx => stopAllOf(tx, asker.user, asker.user, "stopped by its owner"));
  return answer({ stopped });
};

/**
 * AG11, A27: `POST /api/v1/me/agents/:id/start`, one's stopped agent working again, with fresh
 * proof. It has no key: new keys are made (AG5). Where its time ended, `until` says the next.
 */
export const startOwnAgent = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body: JsonObject = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const asked = (now: number, until: number) => {
    // AG1: starting again is widening it: it works at most 365 days from now.
    const most = now + UNTIL_DAYS_AT_MOST * DAY;
    if (body.until === undefined && until <= now) throw new AtomError("input.invalid", "until: its time ended; a time after now");
    return untilOf(body.until, now, most, Math.min(until, most));
  };
  await kernel.reading(async tx => {
    const agent = await ownAgent(tx, asker, id!);
    asked(Date.now(), Date.parse(String(agent.doc.until)));
  });
  await proven(gate, req, asker.user, body);
  const agent = await writingAs(kernel, asker, async tx => {
    // AG11: its keys end for good first, whether it was stopped or its time ended: starting again gives it none.
    const agent = await stoppedIfLapsed(tx, await ownAgent(tx, asker, id!), asker.user);
    const now = Date.now();
    if (stoppedAt(agent, now) === null) return agent;
    await stopAgent(tx, agent, asker.user, asker.user, "stopped by its owner");
    const until = asked(now, Date.parse(String(agent.doc.until)));
    const { stopped: _, ...doc } = agent.doc;
    return tx.update(agent.id, { doc: { ...doc, stopped: null, until: iso(until), widened: iso(now) }, expecting: agent.revision });
  });
  return answer(shownAgent(agent));
};

/** AG4: `GET /api/v1/agents`, every agent, for an administrator: its name, its owner, when it was last used. */
export const listEveryAgent = (gate: Gate): Handler => async req => {
  const asker = await withSession(gate, req, false);
  return gate.kernel.reading(async tx => {
    if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.get");
    const agents = [];
    const folder = await tx.byUrn("agents");
    let after: string | undefined;
    do {
      const page = folder === null ? { atoms: [], next: null } : await tx.children(folder.id, { limit: 1000, after });
      for (const owner of page.atoms) {
        const user = await tx.get(owner.name);
        for (const agent of await agentsOf(tx, owner.name)) {
          const { id, name, stopped } = shownAgent(agent);
          agents.push({ id, name, owner: { id: owner.name, name: user?.name ?? null }, stopped, used: await lastUsed(tx, owner.name, agent.id) });
        }
      }
      after = page.next ?? undefined;
    } while (after !== undefined);
    return answer({ agents });
  });
};

/** AG4, AG11: `POST /api/v1/agents/:id/stop`, anyone's agent stopped by an administrator. */
export const stopAnyAgent = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const agent = await writingAs(kernel, asker, async tx => {
    if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.edit");
    const found = await agentOf(tx, id!);
    if (found === null) throw new AtomError("atom.not_found");
    await stopAgent(tx, found.agent, found.owner.id, asker.user, "stopped by an administrator");
    return (await tx.get(found.agent.id))!;
  });
  const { id: agentId, name, stopped } = shownAgent(agent);
  return answer({ id: agentId, name, stopped });
};

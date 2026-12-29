// AG11, AG4: stopping agents over the API. The owner stops one agent or all of theirs, an
// administrator stops anyone's; each with a session and no proof. Starting an agent again is
// its owner's, with fresh proof, and gives it no key. An administrator sees every agent.

import { AtomError, type JsonObject } from "../../../contract/model";
import { isActiveAdministrator } from "../activity/access";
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
import { stillStands } from "../store/standing";

/** AG11: `POST /api/v1/me/agents/:id/stop`, one's agent stopped: its keys end for good. */
export const stopOwnAgent = (gate: Gate, clock: () => number = () => Date.now()): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  // Outermost tx has `ws.by === null` so already-expired waiting calls end `expired` by nobody (C3) while owner stop writes as `asker.user`.
  const { agent, changed } = await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    const found = await ownAgent(tx, asker, id!);
    const stoppedNow = await stopAgent(tx, found, asker.user, asker.user, "stopped by its owner", clock());
    return { agent: (await tx.get(found.id))!, changed: stoppedNow };
  });
  if (changed) gate.log?.info(`agent stopped: id=${agent.id}`);
  return answer(shownAgent(agent, clock()));
};

/** AG11: `POST /api/v1/me/agents/stop`, every one of one's agents stopped, in one request. */
export const stopOwnAgents = (gate: Gate, clock: () => number = () => Date.now()): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const stopped = await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    return stopAllOf(tx, asker.user, asker.user, "stopped by its owner", clock());
  });
  if (stopped > 0) gate.log?.info(`agents stopped: count=${stopped}`);
  return answer({ stopped });
};

/**
 * AG11, A27: `POST /api/v1/me/agents/:id/start`, one's stopped agent working again, with fresh
 * proof. It has no key: new keys are made (AG5). Where its time ended, `until` says the next.
 */
export const startOwnAgent = (gate: Gate, clock: () => number = () => Date.now()): Handler => async (req, { id }) => {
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
    asked(clock(), Date.parse(String(agent.doc.until)));
  });
  await proven(gate, req, asker.user, body);
  // Outermost tx has `ws.by === null` so `stoppedIfLapsed` writes by nobody (C3, AG11), while owner's own writes pass `asker.user`.
  const { agent, startedNow } = await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    const now = clock();
    // AG11: its keys end for good first, whether it was stopped or its time ended: starting again gives it none.
    const found = await stoppedIfLapsed(tx, await ownAgent(tx, asker, id!), asker.user, now);
    if (stoppedAt(found, now) === null) return { agent: found, startedNow: false };
    await stopAgent(tx, found, asker.user, asker.user, "stopped by its owner", now);
    const fresh = (await tx.get(found.id))!;
    const until = asked(now, Date.parse(String(fresh.doc.until)));
    const { stopped: _, ...doc } = fresh.doc;
    return {
      agent: await tx.update(fresh.id, { doc: { ...doc, stopped: null, until: iso(until), widened: iso(now) }, expecting: fresh.revision }, asker.user),
      startedNow: true,
    };
  });
  if (startedNow) gate.log?.info(`agent started: id=${agent.id}`);
  return answer(shownAgent(agent, clock()));
};

/** AG4: `GET /api/v1/agents`, every agent, for an administrator: its name, its owner, when it was last used. */
export const listEveryAgent = (gate: Gate, clock: () => number = () => Date.now()): Handler => async req => {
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
          const { id, name, stopped } = shownAgent(agent, clock());
          agents.push({ id, name, owner: { id: owner.name, name: user?.name ?? null }, stopped, used: await lastUsed(tx, owner.name, agent.id) });
        }
      }
      after = page.next ?? undefined;
    } while (after !== undefined);
    return answer({ agents });
  });
};

/** AG4, AG11: `POST /api/v1/agents/:id/stop`, anyone's agent stopped by an administrator. */
export const stopAnyAgent = (gate: Gate, clock: () => number = () => Date.now()): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const { agent, changed } = await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    if (!(await isActiveAdministrator(tx, asker))) throw new AtomError("permission.denied", "system.edit");
    const found = await agentOf(tx, id!);
    if (found === null) throw new AtomError("atom.not_found");
    const stoppedNow = await stopAgent(tx, found.agent, found.owner.id, asker.user, "stopped by an administrator", clock());
    return { agent: (await tx.get(found.agent.id))!, changed: stoppedNow };
  });
  const { id: agentId, name, stopped } = shownAgent(agent, clock());
  if (changed) gate.log?.info(`agent stopped: id=${agentId} by=admin`);
  return answer({ id: agentId, name, stopped });
};

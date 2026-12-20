// The requests about agents (the-agents.md, AG1 to AG5, AG11): each path, and the function that
// answers it. Every one is asked in a session (AG4: an agent's key makes, changes and stops no agent).

import type { Routes } from "../serve";
import type { Gate } from "../signin/gate";
import { changeOwnAgent, listAgents, makeOwnAgent, removeOwnAgent, seeOwnAgent } from "./agents";
import { endKey, listKeys, makeKey } from "./keys";
import { listEveryAgent, startOwnAgent, stopAnyAgent, stopOwnAgent, stopOwnAgents } from "./stopping";

export function agentRoutes(gate: Gate, clock: () => number = () => Date.now()): Routes {
  return {
    "/api/v1/me/agents": { GET: listAgents(gate, clock), POST: makeOwnAgent(gate, clock) },
    "/api/v1/me/agents/stop": { POST: stopOwnAgents(gate, clock) },
    "/api/v1/me/agents/:id": { GET: seeOwnAgent(gate, clock), PATCH: changeOwnAgent(gate, clock), DELETE: removeOwnAgent(gate) },
    "/api/v1/me/agents/:id/stop": { POST: stopOwnAgent(gate, clock) },
    "/api/v1/me/agents/:id/start": { POST: startOwnAgent(gate, clock) },
    "/api/v1/me/agents/:id/keys": { GET: listKeys(gate, clock), POST: makeKey(gate, clock) },
    "/api/v1/me/agents/:id/keys/:key": { DELETE: endKey(gate) },
    "/api/v1/agents": { GET: listEveryAgent(gate, clock) },
    "/api/v1/agents/:id/stop": { POST: stopAnyAgent(gate, clock) },
  };
}

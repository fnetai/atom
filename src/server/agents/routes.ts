// The requests about agents (the-agents.md, AG1 to AG5, AG11): each path, and the function that
// answers it. Every one is asked in a session (AG4: an agent's key makes, changes and stops no agent).

import type { Routes } from "../serve";
import type { Gate } from "../signin/gate";
import { changeOwnAgent, listAgents, makeOwnAgent, removeOwnAgent, seeOwnAgent } from "./agents";
import { endKey, listKeys, makeKey } from "./keys";
import { listEveryAgent, startOwnAgent, stopAnyAgent, stopOwnAgent, stopOwnAgents } from "./stopping";

export function agentRoutes(gate: Gate): Routes {
  return {
    "/api/v1/me/agents": { GET: listAgents(gate), POST: makeOwnAgent(gate) },
    "/api/v1/me/agents/stop": { POST: stopOwnAgents(gate) },
    "/api/v1/me/agents/:id": { GET: seeOwnAgent(gate), PATCH: changeOwnAgent(gate), DELETE: removeOwnAgent(gate) },
    "/api/v1/me/agents/:id/stop": { POST: stopOwnAgent(gate) },
    "/api/v1/me/agents/:id/start": { POST: startOwnAgent(gate) },
    "/api/v1/me/agents/:id/keys": { GET: listKeys(gate), POST: makeKey(gate) },
    "/api/v1/me/agents/:id/keys/:key": { DELETE: endKey(gate) },
    "/api/v1/agents": { GET: listEveryAgent(gate) },
    "/api/v1/agents/:id/stop": { POST: stopAnyAgent(gate) },
  };
}

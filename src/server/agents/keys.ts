// AG5: an agent's keys, made by its owner in a session with fresh proof (A27), shown once and kept
// as a token is (A31: its digest), naming at most what the agent names and ending no later than
// its `until`; seen, and ended.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { type Asker, writingAs } from "../asker";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { endToken, keysOf, makeAgentKey, TOKEN_DAYS_AT_MOST, tokenEndedAt, type TokenSpec } from "../store/tokens";
import { proven } from "../yours/proof";
import { withSession } from "../yours/shared";
import { ownAgent, shownKey } from "./agents";
import { namedBy, stoppedAt } from "./kept";
import { atomsOf, permissionsOf } from "./spec";

/** A32: a key lasts this long unless it is made to end sooner, and never past its agent's `until`. */
const KEY_DAYS = 90;

/**
 * AG5, A33: what a new key of the agent may do: at most what the agent names. A permission the
 * agent does not name is `403 permission.denied` naming it; with no permissions said, the
 * agent's. Where the agent names atoms, each atom of the key lies at or below one of them.
 */
async function keySpec(kernel: KernelReader, asker: Asker, agent: Atom, body: JsonObject, now = Date.now()): Promise<TokenSpec> {
  const { name, days } = body;
  if (typeof name !== "string" || name.trim() === "" || [...name].length > 100) throw new AtomError("input.invalid", "name: 1 to 100 characters");
  // AG11: a stopped agent has no key; starting it again comes first.
  if (stoppedAt(agent, now) !== null) throw new AtomError("agent.stopped");
  const named = namedBy(agent);
  const permissions = body.permissions === undefined ? named.permissions : await permissionsOf(kernel, body.permissions);
  for (const permission of permissions) if (!named.permissions.includes(permission)) throw new AtomError("permission.denied", permission);
  const atoms = await atomsOf(kernel, asker, body.atoms);
  if (atoms !== null && named.atoms !== null) {
    const tops = named.atoms;
    for (const atom of atoms) if (!tops.some(top => atom.path.includes(top))) throw new AtomError("permission.denied", permissions[0]!);
  }
  if (days !== undefined && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= TOKEN_DAYS_AT_MOST)) {
    throw new AtomError("input.invalid", `days: a whole number from 1 to ${TOKEN_DAYS_AT_MOST}`);
  }
  return { label: name, permissions, atoms: atoms === null ? null : atoms.map(atom => atom.id), days: (days as number | undefined) ?? KEY_DAYS };
}

/** AG5: `GET /api/v1/me/agents/:id/keys`, the agent's keys that have not ended. */
export const listKeys = (gate: Gate, clock: () => number = () => Date.now()): Handler => async (req, { id }) => {
  const asker = await withSession(gate, req, false);
  return gate.kernel.reading(async tx => {
    const agent = await ownAgent(tx, asker, id!);
    const now = clock();
    return answer({ keys: (await keysOf(tx, asker.user, agent.id)).filter(key => tokenEndedAt(key, now) === null).map(shownKey) });
  });
};

/** AG5, A27, A31: `POST /api/v1/me/agents/:id/keys`, a key of the agent, shown once, with fresh proof. */
export const makeKey = (gate: Gate, clock: () => number = () => Date.now()): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await kernel.reading(async tx => keySpec(tx, asker, await ownAgent(tx, asker, id!), body, clock()));
  await proven(gate, req, asker.user, body);
  const { token, atom, agentId } = await writingAs(kernel, asker, async tx => {
    const agent = await ownAgent(tx, asker, id!);
    const now = clock();
    const minted = await makeAgentKey(tx, asker.user, agent, await keySpec(tx, asker, agent, body, now), now);
    return { ...minted, agentId: agent.id };
  });
  gate.log?.info(`agent key created: agent=${agentId} id=${atom.id}`);
  return answer({ token, ...shownKey(atom) }, 201);
};

/** AG5, A32: `DELETE /api/v1/me/agents/:id/keys/:key`, one key of the agent ended. */
export const endKey = (gate: Gate): Handler => async (req, { id, key }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const { ended, agentId, keyId } = await writingAs(kernel, asker, async tx => {
    const agent = await ownAgent(tx, asker, id!);
    const found = (await keysOf(tx, asker.user, agent.id)).find(one => one.id === (key as Id));
    if (found === undefined) throw new AtomError("atom.not_found");
    return { ended: (await endToken(tx, found, "ended by its owner")) ? 1 : 0, agentId: agent.id, keyId: found.id };
  });
  if (ended > 0) gate.log?.info(`agent key revoked: agent=${agentId} id=${keyId}`);
  return answer({ ended });
};

// AG1, AG2, AG4: one's agents, over the API in a session: made and widened with fresh proof
// (A27), narrowed without it, seen, and removed. An agent's keys are in keys.ts, stopping it in
// stopping.ts.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { type Asker, writingAs } from "../asker";
import { readable } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { answer, type Handler } from "../serve";
import type { Gate } from "../signin/gate";
import { iso } from "../store/folders";
import { keysOf, makeAgentKey, TOKEN_DAYS_AT_MOST, tokenEndedAt } from "../store/tokens";
import { proven } from "../yours/proof";
import { withSession } from "../yours/shared";
import { removeHeldCallsOfAgent } from "./held";
import { holdsFromDoc, holdsInput, holdsWidens } from "./holds";
import { AGENT, AGENTS_AT_MOST, agentOf, agentsOf, NEW_HOLDS, namedBy, ownerFolderOf, shownAgent, stoppedAt, untilAtMost } from "./kept";
import type { AgentReads } from "./reads";
import { stopAgent } from "./stop";
import { type AgentSpec, atomsOf, descriptionOf, nameOf, newAgentSpec, ownerHolds, permissionsOf, untilOf, widens } from "./spec";
import { stillStands } from "../store/standing";

const FIRST_KEY_DAYS = 90;

/** Validates optional `key_name` / `key_days` on `POST /api/v1/me/agents` (same rules as `POST /me/agents/:id/keys`). */
function firstKeyInput(body: JsonObject): { name: string; days: number } | null {
  if (body.key_name === undefined) {
    if (body.key_days !== undefined) throw new AtomError("input.invalid", "key_days requires key_name");
    return null;
  }
  const { key_name, key_days } = body;
  if (typeof key_name !== "string" || key_name.trim() === "" || [...key_name].length > 100) {
    throw new AtomError("input.invalid", "key_name: 1 to 100 characters");
  }
  if (key_days !== undefined && !(Number.isInteger(key_days) && (key_days as number) >= 1 && (key_days as number) <= TOKEN_DAYS_AT_MOST)) {
    throw new AtomError("input.invalid", `key_days: a whole number from 1 to ${TOKEN_DAYS_AT_MOST}`);
  }
  return { name: key_name, days: (key_days as number | undefined) ?? FIRST_KEY_DAYS };
}

/** AG1, W3: one's own agent by its id; another's, or none, is not there. */
export async function ownAgent(kernel: KernelReader, asker: Asker, id: Id): Promise<Atom> {
  const found = await agentOf(kernel, id);
  if (found === null || found.owner.id !== asker.user) throw new AtomError("atom.not_found");
  return found.agent;
}

/** AG1: no two of an owner's agents have one name (`409 agent.exists`). */
async function nameFree(kernel: KernelReader, owner: Id, label: string, besides?: Id): Promise<void> {
  for (const agent of await agentsOf(kernel, owner)) {
    if (agent.id !== besides && agent.doc.label === label) throw new AtomError("agent.exists");
  }
}

/** AG1: when it was last used: the latest use of any of its keys. */
export async function lastUsed(kernel: KernelReader, owner: Id, agent: Id): Promise<string | null> {
  let last: string | null = null;
  for (const key of await keysOf(kernel, owner, agent)) {
    const used = key.doc.used;
    if (typeof used === "string" && (last === null || used > last)) last = used;
  }
  return last;
}

/** AG5: a key as its owner sees it: its name, what it may do, when; never the key. */
export function shownKey(key: Atom) {
  const { label, permissions, atoms, made, used, ends } = key.doc;
  return { id: key.id, name: label, permissions, atoms, made, used, ends };
}

/** AG11: an agent whose `until` passed and that nobody has written stopped is stopped now, by nobody, its keys ended for good; the agent as it then is. */
export async function stoppedIfLapsed(kernel: KernelWriter, agent: Atom, owner: Id, now = Date.now()): Promise<Atom> {
  const written = typeof agent.doc.stopped === "object" && agent.doc.stopped !== null;
  if (written || stoppedAt(agent, now) === null) return agent;
  await stopAgent(kernel, agent, owner, null, "its time ended", now);
  return (await kernel.get(agent.id))!;
}

/** AG1, AG4, AG11: an agent with its keys that have not ended (a stopped agent has none) and when it was last used. */
async function shownWhole(kernel: KernelReader, owner: Id, agent: Atom, now = Date.now()) {
  const keys = stoppedAt(agent, now) !== null ? [] : (await keysOf(kernel, owner, agent.id)).filter(key => tokenEndedAt(key, now) === null).map(shownKey);
  return { ...shownAgent(agent, now), used: await lastUsed(kernel, owner, agent.id), keys };
}

/**
 * AG1: an agent made: an atom of `atom.agent` at `agents/<owner>/<its own id>`, at most 32 of
 * an owner's. Made under a name of its own first, then named by its id, in one transaction.
 */
export async function makeAgent(kernel: KernelWriter, owner: Id, spec: AgentSpec): Promise<Atom> {
  if ((await agentsOf(kernel, owner)).length >= AGENTS_AT_MOST) throw new AtomError("agent.too_many", String(AGENTS_AT_MOST));
  await nameFree(kernel, owner, spec.label);
  const folder = await ownerFolderOf(kernel, owner, true);
  const now = iso(Date.now());
  const doc: JsonObject = {
    type: AGENT,
    label: spec.label,
    description: spec.description,
    permissions: spec.permissions,
    atoms: spec.atoms,
    holds: (spec.holds ?? NEW_HOLDS) as unknown as JsonObject[],
    until: iso(spec.until),
    made: now,
    widened: now,
  };
  const made = await kernel.create({ parent_id: folder.id, doc: { name: `new-${Bun.randomUUIDv7()}`, ...doc } });
  return kernel.update(made.id, { doc: { name: made.id, ...doc } });
}

/** AG1, AG4: `GET /api/v1/me/agents`, one's agents (with readable place names, hiding unreadable ones). */
export const listAgents = (gate: Gate, clock: () => number = () => Date.now()): Handler => async req => {
  const asker = await withSession(gate, req, false);
  return gate.kernel.reading(async tx => {
    const now = clock();
    const agents = [];
    for (const agent of await agentsOf(tx, asker.user)) {
      let places: { shown: Array<{ id: Id; name: string; type: string }>; hidden: number } | null = null;
      if (Array.isArray(agent.doc.atoms)) {
        const shown: Array<{ id: Id; name: string; type: string }> = [];
        let hidden = 0;
        for (const rawId of agent.doc.atoms) {
          const aid = String(rawId);
          const seen = await readable(tx, asker, await tx.get(aid));
          if (seen !== null) shown.push({ id: seen.id, name: seen.name, type: seen.type });
          else hidden++;
        }
        places = { shown, hidden };
      }
      agents.push({ ...shownAgent(agent, now), used: await lastUsed(tx, asker.user, agent.id), places });
    }
    return answer({ agents });
  });
};

/** AG1, AG2, AG4, AG5, A27: `POST /api/v1/me/agents`, an agent made by its owner, with fresh proof (and optional first key in the same transaction via `key_name`). */
export const makeOwnAgent = (gate: Gate, clock: () => number = () => Date.now()): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  // What the request is, before the proof is asked: a wrong one is not counted for a request that is wrong anyway.
  const firstKey = firstKeyInput(body);
  await kernel.reading(tx => newAgentSpec(tx, asker, body, clock()));
  await proven(gate, req, asker.user, body);
  const { agent, minted } = await writingAs(kernel, asker, async tx => {
    const now = clock();
    const spec = await newAgentSpec(tx, asker, body, now);
    const made = await makeAgent(tx, asker.user, spec);
    const key =
      firstKey === null
        ? null
        : await makeAgentKey(tx, asker.user, made, { label: firstKey.name, permissions: spec.permissions, atoms: spec.atoms, days: firstKey.days }, now);
    return { agent: made, minted: key };
  });
  const whole = await kernel.reading(tx => shownWhole(tx, asker.user, agent, clock()));
  gate.log?.info(`agent created: id=${agent.id}`);
  if (minted !== null) gate.log?.info(`agent key created: agent=${agent.id} id=${minted.atom.id}`);
  return answer(minted === null ? whole : { ...whole, key: { token: minted.token, ...shownKey(minted.atom) } }, 201);
};

/** AG1: `GET /api/v1/me/agents/:id`, one's agent, with its keys. */
export const seeOwnAgent = (gate: Gate, clock: () => number = () => Date.now()): Handler => async (req, { id }) => {
  const asker = await withSession(gate, req, false);
  return gate.kernel.reading(async tx => answer(await shownWhole(tx, asker.user, await ownAgent(tx, asker, id!), clock())));
};

/** AG4, AG7: what a change of an agent makes it, and whether that widens it. */
async function changed(kernel: KernelReader, asker: Asker, agent: Atom, body: JsonObject, now: number): Promise<{ doc: JsonObject; wider: boolean }> {
  const was = namedBy(agent);
  const wasHolds = holdsFromDoc(agent.doc);
  const permissions = body.permissions === undefined ? was.permissions : await permissionsOf(kernel, body.permissions);
  const atoms = body.atoms === undefined ? was.atoms : ((await atomsOf(kernel, asker, body.atoms))?.map(atom => atom.id) ?? null);
  const holds = body.holds === undefined ? wasHolds : await holdsInput(kernel, asker, body.holds);
  const until = Date.parse(String(agent.doc.until));
  const wider =
    (await widens(kernel, was, { permissions, atoms })) ||
    holdsWidens(wasHolds, holds) ||
    (body.until !== undefined && untilOf(body.until, now, untilAtMost(now), until) > until);
  // AG1: widened, it works at most 365 days from now; narrowed, no later than it did.
  const said = untilOf(body.until, now, wider ? untilAtMost(now) : Math.max(until, now + 1), until);
  const doc: JsonObject = { ...agent.doc, permissions, atoms, holds: holds as unknown as JsonObject[], until: iso(said) };
  if (body.name !== undefined) doc.label = nameOf(body.name);
  if (body.description !== undefined) doc.description = descriptionOf(body.description);
  if (wider) {
    // AG2: what a wider agent names, its owner holds where it names atoms, now.
    let named: Atom[] | null = null;
    if (atoms !== null) {
      named = [];
      for (const atomId of atoms) {
        const atom = await kernel.get(atomId);
        if (atom === null) throw new AtomError("atom.not_found");
        named.push(atom);
      }
    }
    await ownerHolds(kernel, asker, permissions, named);
    doc.widened = iso(now);
  }
  return { doc, wider };
}

/**
 * AG4, A27: `PATCH /api/v1/me/agents/:id` with what changes (`name`, `description`,
 * `permissions`, `atoms`, `until`). Widening it (a permission, an atom, a later `until`) needs
 * fresh proof; narrowing it, a session alone.
 */
export const changeOwnAgent = (gate: Gate, clock: () => number = () => Date.now()): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const { wider } = await kernel.reading(async tx => changed(tx, asker, await ownAgent(tx, asker, id!), body, clock()));
  if (wider) await proven(gate, req, asker.user, body);
  // Outermost tx has `ws.by === null` so `stoppedIfLapsed` writes by nobody (C3, AG11), while owner's own update passes `asker.user`.
  const agent = await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    const now = clock();
    // AG11: an agent whose time ended is stopped, by nobody, with all its keys and waiting held calls, before anything else changes it.
    const agent = await stoppedIfLapsed(tx, await ownAgent(tx, asker, id!), asker.user, now);
    const { doc, wider: nowWider } = await changed(tx, asker, agent, body, now);
    // What was asked again in the transaction widens where it did not before: it is asked with proof.
    if (nowWider && !wider) throw new AtomError("sign_in.again");
    if (doc.label !== agent.doc.label) await nameFree(tx, asker.user, String(doc.label), agent.id);
    return tx.update(agent.id, { doc, expecting: agent.revision }, asker.user);
  });
  return answer(await kernel.reading(tx => shownWhole(tx, asker.user, agent, clock())));
};

/** AG1, AG5, AG13: `DELETE /api/v1/me/agents/:id`, an agent removed, with its keys, held calls, trail, and read counts. A session, no proof: it narrows. */
export const removeOwnAgent = (gate: Gate, agentReads?: AgentReads): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  let removedId: Id | null = null;
  await writingAs(kernel, asker, async tx => {
    const agent = await ownAgent(tx, asker, id!);
    removedId = agent.id;
    for (const key of await keysOf(tx, asker.user, agent.id)) await tx.remove(key.id);
    await removeHeldCallsOfAgent(tx, agent.id, asker.user);
    await tx.remove(agent.id);
    await tx.deleteAgentTrailAndReads({ agentId: agent.id });
  });
  if (removedId !== null) {
    agentReads?.dropAgent(removedId);
    gate.log?.info(`agent removed: id=${removedId}`);
  }
  return answer({ removed: id });
};

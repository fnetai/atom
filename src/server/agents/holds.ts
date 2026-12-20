// AG7, AG8: hold rules on every door (API, `/mcp`, gateway addresses, messages to runs).
// Hold rules are asked after AG2 and AG3; a call those refuse is refused, never held.
// A call an agent's hold rules match is kept as a held call (AG9) and answered `202` waiting
// until the owner allows or refuses it (AG10).

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { readable } from "../atoms";
import { readName, readScope } from "../registry/names";
import { administratorsGroup } from "../store/users";
import { NEW_HOLDS } from "./kept";

/** AG7, AG17: an agent holds at most this many hold rules. */
export const HOLDS_AT_MOST = 32;

/** AG7: a hold rule, as an agent's doc keeps it. */
export interface Hold {
  action: "create" | "update" | "move" | "delete" | "run";
  under?: Id;
  entry?: string;
  outside?: true;
}

/** AG7, AG8: a call of an agent, as its hold rules are asked of it: the atoms it touches, or the entry of the registry a run is of (`@scope/name`). */
export type Call =
  | { action: "create"; parent: Atom }
  | { action: "update"; atom: Atom }
  | { action: "move"; atom: Atom; to: Atom }
  | { action: "delete"; atom: Atom }
  | { action: "run"; entry: string };

const ACTIONS = ["create", "update", "move", "delete", "run"] as const;
const OUTSIDE_ACTIONS = ["create", "update", "move"] as const;

/** Canonical key for deduplicating and comparing hold rules. */
function holdKey(rule: Hold): string {
  return `${rule.action}|${rule.under ?? ""}|${rule.entry ?? ""}|${rule.outside ? "1" : "0"}`;
}

/**
 * AG7: parse and validate an agent's hold rules from an API request (`POST`/`PATCH /api/v1/me/agents`).
 * At most 32 rules; `under` must be an atom the owner may read (`404 atom.not_found`, W3);
 * `outside: true` only with `create`/`update`/`move` and never with `under`; `entry` (`@scope/name`)
 * only with `run`. Anything else is `400 input.invalid`.
 */
export async function holdsInput(kernel: KernelReader, owner: Asker, value: unknown): Promise<Hold[]> {
  if (!Array.isArray(value) || value.length > HOLDS_AT_MOST) {
    throw new AtomError("input.invalid", `holds: a list of at most ${HOLDS_AT_MOST} hold rules`);
  }
  const seen = new Set<string>();
  const holds: Hold[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new AtomError("input.invalid", "holds: each rule is an object");
    }
    const raw = item as JsonObject;
    for (const key of Object.keys(raw)) {
      if (key !== "action" && key !== "under" && key !== "entry" && key !== "outside") {
        throw new AtomError("input.invalid", "holds: unknown field in hold rule");
      }
    }
    if (!(ACTIONS as readonly unknown[]).includes(raw.action)) {
      throw new AtomError("input.invalid", "holds: action must be create, update, move, delete or run");
    }
    const action = raw.action as Hold["action"];
    const rule: Hold = { action };
    if (action === "run") {
      if (raw.under !== undefined || raw.outside !== undefined) {
        throw new AtomError("input.invalid", "holds: run rules only take entry");
      }
      if (raw.entry !== undefined) {
        if (typeof raw.entry !== "string") throw new AtomError("input.invalid", "holds: entry must be @scope/name");
        const parts = raw.entry.split("/");
        if (parts.length !== 2) throw new AtomError("input.invalid", "holds: entry must be @scope/name");
        rule.entry = `${readScope(parts[0]!)}/${readName(parts[1]!)}`;
      }
    } else {
      if (raw.entry !== undefined) {
        throw new AtomError("input.invalid", "holds: entry is only for run rules");
      }
      if (raw.under !== undefined && raw.outside !== undefined) {
        throw new AtomError("input.invalid", "holds: outside cannot be combined with under");
      }
      if (raw.outside !== undefined) {
        if (raw.outside !== true || !(OUTSIDE_ACTIONS as readonly string[]).includes(action)) {
          throw new AtomError("input.invalid", "holds: outside: true is only for create, update or move");
        }
        rule.outside = true;
      }
      if (raw.under !== undefined) {
        if (typeof raw.under !== "string" || raw.under.length === 0) {
          throw new AtomError("input.invalid", "holds: under must be an atom id");
        }
        const atom = await readable(kernel, owner, await kernel.get(raw.under));
        if (atom === null) throw new AtomError("atom.not_found");
        rule.under = atom.id;
      }
    }
    const key = holdKey(rule);
    if (!seen.has(key)) {
      seen.add(key);
      holds.push(rule);
    }
  }
  return holds;
}

/**
 * AG4: whether changing hold rules from `was` to `now` widens the agent (needs fresh proof A27).
 * Fail-closed: every previous rule must be kept verbatim or strictly subsumed by blanket rules
 * (accounting for AG8, where a rule with `under` also holds every `move` touching it).
 */
export function holdsWidens(was: readonly Hold[], now: readonly Hold[]): boolean {
  const nowKeys = new Set(now.map(holdKey));
  const blanket = new Set(now.filter(r => r.under === undefined && r.entry === undefined && r.outside === undefined).map(r => r.action));
  for (const prev of was) {
    if (nowKeys.has(holdKey(prev))) continue;
    if (prev.under !== undefined) {
      if (blanket.has(prev.action) && blanket.has("move")) continue;
      return true;
    }
    if (blanket.has(prev.action)) continue;
    return true;
  }
  return false;
}

/**
 * AG7: read hold rules from an agent's doc; fails closed to `NEW_HOLDS` if missing or any rule is malformed.
 */
export function holdsFromDoc(doc: JsonObject | undefined): Hold[] {
  const said = doc?.holds;
  if (!Array.isArray(said)) return NEW_HOLDS.map(r => ({ ...(r as unknown as Hold) }));
  const holds: Hold[] = [];
  for (const one of said) {
    if (typeof one !== "object" || one === null || Array.isArray(one)) {
      return NEW_HOLDS.map(r => ({ ...(r as unknown as Hold) }));
    }
    const rule = one as JsonObject;
    if (!(ACTIONS as readonly unknown[]).includes(rule.action)) {
      return NEW_HOLDS.map(r => ({ ...(r as unknown as Hold) }));
    }
    holds.push({
      action: rule.action as Hold["action"],
      ...(typeof rule.under === "string" ? { under: rule.under } : {}),
      ...(typeof rule.entry === "string" ? { entry: rule.entry } : {}),
      ...(rule.outside === true ? { outside: true as const } : {}),
    });
  }
  return holds;
}

/**
 * AG7: an agent's hold rules. Where the agent keeps none it can read, it holds as a new agent does: Atom fails closed.
 */
export async function holdsOf(kernel: KernelReader, agent: Id): Promise<Hold[]> {
  return holdsFromDoc((await kernel.get(agent))?.doc);
}

/** AG7: a place is the owner's own when the grant list that governs it grants no user but the owner and no group but the administrators. */
const GRANTS_LOOKED_AT_MOST = 2000;
async function ownPlace(kernel: KernelReader, owner: Id, atom: Atom): Promise<boolean> {
  const governs = await kernel.governing(atom.id);
  const lists = await kernel.byUrn("rbac");
  const administrators = await administratorsGroup(kernel);
  if (governs === null || lists === null) return false;
  const list = await kernel.child(lists.id, governs);
  if (list === null) return false;
  let looked = 0;
  let after: string | undefined;
  do {
    const page = await kernel.children(list.id, { limit: 1000, after });
    for (const grant of page.atoms) {
      if (++looked > GRANTS_LOOKED_AT_MOST) return false;
      if (grant.type === "atom.rbac.user" && grant.name !== owner) return false;
      if (grant.type === "atom.rbac.group" && grant.name !== administrators) return false;
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  return true;
}

/** AG8: whether `atom` lies at or below `top`. */
const atOrBelow = (atom: Atom, top: Id): boolean => atom.path.includes(top);

/**
 * AG8: which side of the call a rule holds, or null where it holds none: `"from"` the atom a
 * call changes, moves or removes (or the run), `"to"` the parent of a new atom or of a move.
 */
async function held(kernel: KernelReader, owner: Id, rule: Hold, call: Call): Promise<"from" | "to" | null> {
  if (call.action === "run") {
    if (rule.action !== "run") return null;
    return rule.entry === undefined || rule.entry === call.entry ? "from" : null;
  }
  if (rule.action === "run" || rule.entry !== undefined) return null;
  if (rule.under !== undefined) {
    const top = await kernel.get(rule.under);
    const holdsBelow = (atom: Atom) => atOrBelow(atom, rule.under!);
    // the subtree a call takes: what X lies below goes with it
    const takes = (atom: Atom) => top !== null && atOrBelow(top, atom.id);
    // AG8: whatever its action, a rule with `under` holds every move that touches it.
    if (call.action === "move") return holdsBelow(call.atom) || takes(call.atom) ? "from" : holdsBelow(call.to) ? "to" : null;
    if (rule.action !== call.action) return null;
    if (call.action === "create") return holdsBelow(call.parent) ? "to" : null;
    if (call.action === "update") return holdsBelow(call.atom) ? "from" : null;
    return holdsBelow(call.atom) || takes(call.atom) ? "from" : null;
  }
  if (rule.action !== call.action) return null;
  if (rule.outside === true) {
    if (call.action === "create") return (await ownPlace(kernel, owner, call.parent)) ? null : "to";
    if (call.action === "update") return (await ownPlace(kernel, owner, call.atom)) ? null : "from";
    if (call.action === "move") return !(await ownPlace(kernel, owner, call.atom)) ? "from" : !(await ownPlace(kernel, owner, call.to)) ? "to" : null;
    // AG7: `outside` is not for a delete; such a rule holds nothing more than it says.
    return null;
  }
  return call.action === "create" ? "to" : "from";
}

/**
 * AG7, AG8: whether an agent's hold rules match `call`. Returns `"from" | "to"` when held, or
 * `null` when not held, when no agent asks, or when the call is already executing as an
 * owner-allowed held call (`asker.agent.allowed_by !== undefined`).
 */
export async function matchesHold(kernel: KernelReader, asker: Asker, call: Call): Promise<"from" | "to" | null> {
  if (asker.agent === undefined || asker.agent.allowed_by !== undefined) return null;
  for (const rule of await holdsOf(kernel, asker.agent.id)) {
    const side = await held(kernel, asker.agent.owner, rule, call);
    if (side !== null) return side;
  }
  return null;
}

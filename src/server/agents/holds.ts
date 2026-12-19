// AG7, AG8 as Part 1a keeps them: an agent's hold rules are asked on every door, matched as AG8
// says, and a call one of them would hold is refused (`403 permission.denied`, naming the
// permission the call asks for). Held calls (AG9, AG10) are Part 2: until then Atom fails
// closed, and Part 2 answers such a call `202` with a held call in place of the refusal.

import { administratorsGroup } from "../store/users";
import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import type { Asker } from "../asker";
import { NEW_HOLDS } from "./kept";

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

/**
 * AG7: an agent's hold rules. A rule that is not one AG7 takes holds every call of its action;
 * where the agent keeps none it can read, it holds as a new agent does: Atom fails closed.
 */
export async function holdsOf(kernel: KernelReader, agent: Id): Promise<Hold[]> {
  const said = (await kernel.get(agent))?.doc.holds;
  const kept = Array.isArray(said) ? said : NEW_HOLDS;
  const holds: Hold[] = [];
  for (const one of kept) {
    if (typeof one !== "object" || one === null || Array.isArray(one)) continue;
    const rule = one as JsonObject;
    if (!(ACTIONS as readonly unknown[]).includes(rule.action)) continue;
    holds.push({
      action: rule.action as Hold["action"],
      ...(typeof rule.under === "string" ? { under: rule.under } : {}),
      ...(typeof rule.entry === "string" ? { entry: rule.entry } : {}),
      ...(rule.outside === true ? { outside: true as const } : {}),
    });
  }
  return holds;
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

/** W4: the permission a held call asked for, as it is named in its refusal. */
function asked(call: Call, side: "from" | "to"): string {
  const named = (permission: string, atom: Atom) => (atom.system && permission.startsWith("atom.") ? `system.${permission.slice(5)}` : permission);
  switch (call.action) {
    case "create":
      return named("atom.create", call.parent);
    case "update":
      return named("atom.edit", call.atom);
    case "delete":
      return named("atom.delete", call.atom);
    case "move":
      return side === "from" ? named("atom.delete", call.atom) : named("atom.create", call.to);
    case "run":
      return "address.open";
  }
}

/**
 * AG7, AG8, Part 1a: a call of an agent that one of its hold rules holds is refused, on every
 * door, after what AG2 and AG3 refuse. Nothing is done and nothing is kept.
 */
export async function refuseHeld(kernel: KernelReader, asker: Asker, call: Call): Promise<void> {
  if (asker.agent === undefined) return;
  for (const rule of await holdsOf(kernel, asker.agent.id)) {
    const side = await held(kernel, asker.agent.owner, rule, call);
    if (side !== null) throw new AtomError("permission.denied", asked(call, side));
  }
}

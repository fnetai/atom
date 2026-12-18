// What keeps a user able to sign in (A38, A44): the ways that are on, and the ways of its own
// that sign in alone with them. A change by a user that would leave it none is refused.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { passkeysOffered } from "../passkeys";
import type { Gate } from "../signin/gate";
import { folderOf, PASSKEY } from "../store/folders";
import { passwordAtomOf } from "../store/passwords";
import { LINK, linkHolds } from "../store/providers";

export const WAYS = ["password", "passkey", "totp", "provider"] as const;
export type Ways = Record<(typeof WAYS)[number], boolean>;

/** A44: the ways that are on: a way is on only when the settings say it is. */
export async function waysOn(kernel: KernelReader): Promise<Ways> {
  const ways = ((await kernel.byUrn("settings/sign-in"))!.doc.ways ?? {}) as JsonObject;
  return Object.fromEntries(WAYS.map(way => [way, ways[way] === true])) as Ways;
}

/** What a change takes away: one of the user's ways, or a provider with every link to it. */
export interface Gone {
  way?: Id;
  provider?: Id;
}

/**
 * A38, A44: the ways that sign in alone that a user has and could still use with these
 * switches, once what is gone is gone: its password, a passkey where passkeys are offered,
 * a link to a provider there is.
 */
export async function keptWays(gate: Gate, user: Id, ways: Ways, gone: Gone = {}, kernel: KernelReader = gate.kernel): Promise<string[]> {
  const kept: string[] = [];
  const pw = await passwordAtomOf(kernel, user);
  if (ways.password && pw !== null && pw.id !== gone.way) kept.push("password");
  const folder = await folderOf(kernel, "sign-in", user, false);
  const own = folder === null ? [] : (await kernel.children(folder.id, { limit: 1000 })).atoms.filter(way => way.id !== gone.way && way.doc.pending !== true);
  if (ways.passkey && passkeysOffered(gate.origin) && own.some(way => way.type === PASSKEY)) kept.push("passkey");
  const linked: Atom[] = [];
  for (const way of own) {
    if (way.type === LINK && way.doc.provider !== gone.provider && (await linkHolds(kernel, way))) linked.push(way);
  }
  if (ways.provider && linked.length > 0) kept.push("provider");
  return kept;
}

/**
 * A38, A44: a change that takes away the user's last way of its own to sign in alone is refused:
 * one after which it keeps none, when it kept one before. A change that takes away nothing it
 * signs in with (an app, a provider it has no link to) is never refused for this. A change of
 * the settings (`whenever`) is refused whenever it would leave none.
 */
export async function keepsAWay(gate: Gate, user: Id, ways: Ways, gone: Gone = {}, whenever = false, kernel: KernelReader = gate.kernel): Promise<void> {
  if ((await keptWays(gate, user, ways, gone, kernel)).length > 0) return;
  if (whenever || (await keptWays(gate, user, await waysOn(kernel), {}, kernel)).length > 0) throw new AtomError("input.invalid", "you would keep no way of your own to sign in");
}

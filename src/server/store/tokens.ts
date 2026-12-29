// Tokens for programs as they are kept (A31, A32, A54): found by the digest of their text, ended,
// and remembered for a while.

import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { agentOf, stoppedAt } from "../agents/kept";
import { digestOf, newProgramToken, programTokenShape } from "../secrets";
import { DAY, everyOne, folderOf, iso, TOKEN, USER } from "./folders";
import { REMEMBERED_DAYS, sessionStandsByDigest, used } from "./sessions";

/** A54: a user has at most this many tokens on, and keeps at most this many ended. */
export const TOKENS_AT_MOST = 100;

/** AG5: an agent has at most this many keys that have not ended, and keeps at most this many ended; counted apart from its owner's (A54). */
export const AGENT_KEYS_AT_MOST = 8;

/** A32: a token ends a year after it is made at the latest. */
export const TOKEN_DAYS_AT_MOST = 365;

/** What a token may do (A33): permissions by name, and, when it names atoms, only on them and below them. */
export interface TokenSpec {
  label: string;
  permissions: string[];
  atoms: Id[] | null;
  days: number;
}

/** A32: when a token ended — when it was ended, or at its end — or null while it is on. */
export function tokenEndedAt(token: Atom, now = Date.now()): number | null {
  if (typeof token.doc.ended === "string") return Date.parse(token.doc.ended);
  const ends = Date.parse(String(token.doc.ends));
  return now < ends ? null : ends;
}

/**
 * A31, A32, A54: a token for the user, shown once; only its digest is kept, as its urn. What
 * ended longer ago than it is remembered goes, and past a hundred ended, the one that ended
 * longest ago; with a hundred on, no other is made.
 */
export async function makeToken(kernel: KernelWriter, user: Id, spec: TokenSpec): Promise<{ token: string; atom: Atom }> {
  const now = Date.now();
  const folder = await folderOf(kernel, "tokens", user, true);
  let on = 0;
  const gone: { token: Atom; ended: number }[] = [];
  for (const token of await everyOne(kernel, "tokens", user, TOKEN)) {
    // SH10: an app's tokens are counted apart, and kept apart (apps/tokens.ts). AG5: and an agent's keys.
    if (typeof token.doc.app === "string" || typeof token.doc.agent === "string") continue;
    const ended = tokenEndedAt(token, now);
    if (ended === null) on++;
    else if (now - ended > REMEMBERED_DAYS * DAY || Number.isNaN(ended)) await kernel.remove(token.id);
    else gone.push({ token, ended });
  }
  if (on >= TOKENS_AT_MOST) throw new AtomError("token.too_many", String(TOKENS_AT_MOST));
  gone.sort((a, b) => a.ended - b.ended);
  for (const { token } of gone.slice(0, Math.max(0, gone.length - TOKENS_AT_MOST))) await kernel.remove(token.id);
  const token = newProgramToken();
  const digest = digestOf(token);
  const atom = await kernel.create({
    parent_id: folder.id,
    doc: { name: digest.slice(0, 16), type: TOKEN, label: spec.label, permissions: spec.permissions, atoms: spec.atoms, made: iso(now), used: null, ends: iso(now + spec.days * DAY) },
    urn: `token/${digest}`,
  });
  return { token, atom };
}

/** AG5: every key of an agent, ended or not: tokens of its owner that name it. */
export async function keysOf(kernel: KernelReader, owner: Id, agent: Id): Promise<Atom[]> {
  return (await everyOne(kernel, "tokens", owner, TOKEN)).filter(token => token.doc.agent === agent);
}

/**
 * AG5, A31, A32: a key of an agent, shown once and kept as its digest, as a token is: a token of
 * its owner that names the agent, ending no later than the agent's `until`. At most 8 that have
 * not ended; of those that ended, what ended longer ago than it is remembered goes, and past 8,
 * the one that ended longest ago.
 */
export async function makeAgentKey(kernel: KernelWriter, owner: Id, agent: Atom, spec: TokenSpec, now = Date.now()): Promise<{ token: string; atom: Atom }> {
  const folder = await folderOf(kernel, "tokens", owner, true);
  let on = 0;
  const gone: { token: Atom; ended: number }[] = [];
  for (const key of await keysOf(kernel, owner, agent.id)) {
    const ended = tokenEndedAt(key, now);
    if (ended === null) on++;
    else if (now - ended > REMEMBERED_DAYS * DAY || Number.isNaN(ended)) await kernel.remove(key.id);
    else gone.push({ token: key, ended });
  }
  if (on >= AGENT_KEYS_AT_MOST) throw new AtomError("token.too_many", String(AGENT_KEYS_AT_MOST));
  gone.sort((a, b) => a.ended - b.ended);
  for (const { token } of gone.slice(0, Math.max(0, gone.length - AGENT_KEYS_AT_MOST))) await kernel.remove(token.id);
  const token = newProgramToken();
  const digest = digestOf(token);
  const until = Date.parse(String(agent.doc.until));
  const ends = Math.min(now + spec.days * DAY, until);
  const atom = await kernel.create({
    parent_id: folder.id,
    doc: { name: digest.slice(0, 16), type: TOKEN, label: spec.label, agent: agent.id, permissions: spec.permissions, atoms: spec.atoms, made: iso(now), used: null, ends: iso(ends) },
    urn: `token/${digest}`,
  });
  return { token, atom };
}

/**
 * A31 to A33, AG5. With an agent's key: `agent`, the agent it is of, which works. `lapsed`: the
 * agent of a key whose `until` passed and that nobody has stopped yet (AG11: it is stopped by nobody).
 */
export type FoundToken =
  | { state: "on"; user: Atom; token: Atom; agent?: Atom }
  | { state: "ended"; token?: Atom; lapsed?: Atom; agentStopped?: boolean }
  | { state: "unknown" };

/**
 * A31, A32: the token text is the token of. One whose shape or check fails is unknown before
 * anything is looked up; one that was ended, is past its end, or whose user is switched off
 * has ended.
 */
export async function tokenOf(kernel: KernelReader, text: string, now = Date.now()): Promise<FoundToken> {
  if (!programTokenShape(text)) return { state: "unknown" };
  const token = await kernel.byUrn(`token/${digestOf(text)}`);
  if (token === null || token.type !== TOKEN) return { state: "unknown" };
  const folder = token.parent_id === null ? null : await kernel.get(token.parent_id);
  const owner = folder === null || folder.parent_id !== (await kernel.byUrn("tokens"))?.id ? null : await kernel.get(folder.name);
  if (owner === null || owner.type !== USER) return { state: "unknown" };
  // A4: a token of a user found switched off is ended there and then (askerOf writes it).
  if (owner.doc.off === true && typeof token.doc.ended !== "string") {
    return { state: "ended", token, ...(typeof token.doc.agent === "string" ? { agentStopped: true } : {}) };
  }
  if (tokenEndedAt(token, now) !== null) {
    if (typeof token.doc.agent === "string") {
      const of = await agentOf(kernel, token.doc.agent);
      if (of !== null && of.owner.id === owner.id && stoppedAt(of.agent, now) !== null) {
        return { state: "ended", agentStopped: true };
      }
    }
    return { state: "ended" };
  }
  if (typeof token.doc.agent !== "string") return { state: "on", user: owner, token };
  // AG5, AG11: an agent's key is its agent's: unknown without it, ended once it stopped.
  const of = await agentOf(kernel, token.doc.agent);
  if (of === null || of.owner.id !== owner.id) return { state: "unknown" };
  if (stoppedAt(of.agent, now) !== null) {
    return typeof of.agent.doc.stopped === "object" && of.agent.doc.stopped !== null
      ? { state: "ended", token, agentStopped: true }
      : { state: "ended", token, lapsed: of.agent, agentStopped: true };
  }
  return { state: "on", user: owner, token, agent: of.agent };
}

/**
 * LV2: read-only token check by atom id (no raw token retained, never writes `used`). AG2, AG11:
 * with `agentRevision`, an agent's key stands only while its agent is as it was when the stream
 * opened: one narrowed, widened or stopped since closes it, as a stop does.
 */
export async function tokenStandsById(kernel: KernelReader, tokenId: Id, now = Date.now(), agentRevision?: number): Promise<boolean> {
  const token = await kernel.get(tokenId);
  if (token === null || token.type !== TOKEN) return false;
  const folder = token.parent_id === null ? null : await kernel.get(token.parent_id);
  const owner = folder === null || folder.parent_id !== (await kernel.byUrn("tokens"))?.id ? null : await kernel.get(folder.name);
  if (owner === null || owner.type !== USER || owner.doc.off === true) return false;
  if (tokenEndedAt(token, now) !== null) return false;
  // SH10: an app's token ends with the session that opened it.
  if (typeof token.doc.app === "string") return typeof token.doc.session === "string" && (await sessionStandsByDigest(kernel, token.doc.session, now));
  // AG11: an agent's key stands while its agent works: a stream of one closes by this same check.
  if (typeof token.doc.agent !== "string") return true;
  const of = await agentOf(kernel, token.doc.agent);
  return of !== null && of.owner.id === owner.id && stoppedAt(of.agent, now) === null && (agentRevision === undefined || of.agent.revision === agentRevision);
}

/** A32: a token ends, and is remembered as ended. Whether it ended one; one past its end is written as ended then. */
export async function endToken(kernel: KernelWriter, found: Atom, why: string, by?: Id): Promise<boolean> {
  const token = await kernel.get(found.id);
  if (token === null || typeof token.doc.ended === "string") return false;
  const lapsed = tokenEndedAt(token);
  const at = lapsed === null || Number.isNaN(lapsed) ? Date.now() : lapsed;
  await kernel.update(token.id, { doc: { ...token.doc, ended: iso(at), why } }, by);
  return lapsed === null;
}

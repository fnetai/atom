// Tokens for programs as they are kept (A31, A32, A54): found by the digest of their text, ended,
// and remembered for a while.

import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { digestOf, newProgramToken, programTokenShape } from "../secrets";
import { DAY, everyOne, folderOf, iso, TOKEN, USER } from "./folders";
import { REMEMBERED_DAYS, used } from "./sessions";

/** A54: a user has at most this many tokens on, and keeps at most this many ended. */
export const TOKENS_AT_MOST = 100;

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
    // SH10: an app's tokens are counted apart, and kept apart (apps/tokens.ts).
    if (typeof token.doc.app === "string") continue;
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

export type FoundToken = { state: "on"; user: Atom; token: Atom } | { state: "ended"; token?: Atom } | { state: "unknown" };

/**
 * A31, A32: the token text is the token of. One whose shape or check fails is unknown before
 * anything is looked up; one that was ended, is past its end, or whose user is switched off
 * has ended.
 */
export async function tokenOf(kernel: KernelReader, text: string): Promise<FoundToken> {
  if (!programTokenShape(text)) return { state: "unknown" };
  const token = await kernel.byUrn(`token/${digestOf(text)}`);
  if (token === null || token.type !== TOKEN) return { state: "unknown" };
  const folder = token.parent_id === null ? null : await kernel.get(token.parent_id);
  const owner = folder === null || folder.parent_id !== (await kernel.byUrn("tokens"))?.id ? null : await kernel.get(folder.name);
  if (owner === null || owner.type !== USER) return { state: "unknown" };
  // A4: a token of a user found switched off is ended there and then (askerOf writes it).
  if (owner.doc.off === true && typeof token.doc.ended !== "string") return { state: "ended", token };
  if (tokenEndedAt(token) !== null) return { state: "ended" };
  return { state: "on", user: owner, token };
}

/** LV2: read-only token check by atom id (no raw token retained, never writes `used`). */
export async function tokenStandsById(kernel: KernelReader, tokenId: Id, now = Date.now()): Promise<boolean> {
  const token = await kernel.get(tokenId);
  if (token === null || token.type !== TOKEN) return false;
  const folder = token.parent_id === null ? null : await kernel.get(token.parent_id);
  const owner = folder === null || folder.parent_id !== (await kernel.byUrn("tokens"))?.id ? null : await kernel.get(folder.name);
  if (owner === null || owner.type !== USER || owner.doc.off === true) return false;
  return tokenEndedAt(token, now) === null;
}

/** A32: a token ends, and is remembered as ended. Whether it ended one; one past its end is written as ended then. */
export async function endToken(kernel: KernelWriter, token: Atom, why: string): Promise<boolean> {
  if (typeof token.doc.ended === "string") return false;
  const lapsed = tokenEndedAt(token);
  const at = lapsed === null || Number.isNaN(lapsed) ? Date.now() : lapsed;
  await kernel.update(token.id, { doc: { ...token.doc, ended: iso(at), why } });
  return lapsed === null;
}

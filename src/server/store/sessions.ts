// Sessions as they are kept (A6 to A8, A53): found by the digest of their token, ended, and
// remembered for a while.

import type { Atom, Id, JsonObject } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { digestOf, newToken } from "../secrets";
import { DAY, folderOf, iso, SESSION, USER } from "./folders";

export interface SessionNumbers {
  idleDays: number;
  latestDays: number;
}

/** A7: the numbers of `settings/sign-in`, 14 and 90 days unless set. */
export async function sessionNumbers(kernel: KernelReader): Promise<SessionNumbers> {
  const session = ((await kernel.byUrn("settings/sign-in"))?.doc.session ?? {}) as JsonObject;
  const days = (value: unknown, otherwise: number) => (Number.isInteger(value) && (value as number) > 0 && (value as number) <= 3650 ? (value as number) : otherwise);
  return { idleDays: days(session.idle_days, 14), latestDays: days(session.latest_days, 90) };
}

/** A8: an ended session is remembered this long, so that it is told from one never given. */
export const REMEMBERED_DAYS = 90;

/** A53: a user has at most this many sessions on. */
export const SESSIONS_AT_MOST = 100;

/**
 * A7: when a session ended — when it was ended, at its latest end, or when it was not used
 * for the idle time — or null while it is on.
 */
export function endedAt(session: Atom, idleDays: number, now = Date.now()): number | null {
  if (typeof session.doc.ended === "string") return Date.parse(session.doc.ended);
  const lapsed = Math.min(Date.parse(String(session.doc.ends)), Date.parse(String(session.doc.used)) + idleDays * DAY);
  return now < lapsed ? null : lapsed;
}

/** OW9: which sign-in way started a session, so recovery marks know who may dismiss or revoke them. */
export interface SessionWay {
  way_id?: string;
  way_at?: string;
  recovery_id?: Id;
}

/** A6: a session, and its token, shown once; only its digest is kept, as its urn. */
export async function makeSession(kernel: KernelWriter, user: Id, how: string, way?: SessionWay, label?: string): Promise<{ token: string; session: Atom }> {
  const token = newToken();
  const digest = digestOf(token);
  const now = Date.now();
  const { latestDays, idleDays } = await sessionNumbers(kernel);
  const folder = await folderOf(kernel, "sessions", user, true);
  // A8: what ended longer ago than it is remembered goes; A53: past a hundred on, the one used
  // longest ago ends, and past a hundred ended, the one that ended longest ago goes.
  const on: Atom[] = [];
  const gone: { session: Atom; ended: number }[] = [];
  let after: string | undefined;
  do {
    const page = await kernel.children(folder.id, { limit: 1000, after });
    for (const session of page.atoms) {
      if (session.type !== SESSION) continue;
      const ended = endedAt(session, idleDays, now);
      if (ended === null) on.push(session);
      else if (now - ended > REMEMBERED_DAYS * DAY) await kernel.remove(session.id);
      else gone.push({ session, ended });
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  on.sort((a, b) => String(a.doc.used).localeCompare(String(b.doc.used)));
  for (const session of on.slice(0, Math.max(0, on.length - (SESSIONS_AT_MOST - 1)))) {
    await endSession(kernel, session, "too many sessions");
    gone.push({ session, ended: now });
  }
  gone.sort((a, b) => a.ended - b.ended);
  for (const { session } of gone.slice(0, Math.max(0, gone.length - SESSIONS_AT_MOST))) await kernel.remove(session.id);
  const session = await kernel.create({
    parent_id: folder.id,
    doc: {
      name: digest.slice(0, 16),
      type: SESSION,
      began: iso(now),
      used: iso(now),
      ends: iso(now + latestDays * DAY),
      how,
      ...(label !== undefined ? { label } : {}),
      ...(way?.way_id !== undefined ? { way_id: way.way_id } : {}),
      ...(way?.way_at !== undefined ? { way_at: way.way_at } : {}),
      ...(way?.recovery_id !== undefined ? { recovery_id: way.recovery_id } : {}),
    },
    urn: `session/${digest}`,
  });
  return { token, session };
}

export type Found = { state: "on"; user: Atom; session: Atom; digest: string } | { state: "ended"; session?: Atom } | { state: "unknown" };

/**
 * A7, A8: the session a token is the token of. It has ended when it was ended, when it was
 * not used for the idle time, at its latest end, or when its user is switched off; it is
 * unknown when Atom never gave it, or its user was removed with it.
 */
export async function sessionOf(kernel: KernelReader, token: string): Promise<Found> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { state: "unknown" };
  const digest = digestOf(token);
  const session = await kernel.byUrn(`session/${digest}`);
  if (session === null || session.type !== SESSION) return { state: "unknown" };
  // Only what lies in a user's folder under `sessions` is a session.
  const folder = session.parent_id === null ? null : await kernel.get(session.parent_id);
  const owner = folder === null || folder.parent_id !== (await kernel.byUrn("sessions"))?.id ? null : await kernel.get(folder.name);
  if (owner === null || owner.type !== USER) return { state: "unknown" };
  if (typeof session.doc.ended === "string") return { state: "ended" };
  // A4: a session of a user found switched off is ended there and then (askerOf writes it): on again, it stays ended.
  if (owner.doc.off === true) return { state: "ended", session };
  if (endedAt(session, (await sessionNumbers(kernel)).idleDays) !== null) return { state: "ended" };
  return { state: "on", user: owner, session, digest };
}

/** LV2: read-only session check by digest (no raw token retained, never writes `used`). */
export async function sessionStandsByDigest(kernel: KernelReader, digest: string, now = Date.now()): Promise<boolean> {
  const session = await kernel.byUrn(`session/${digest}`);
  if (session === null || session.type !== SESSION) return false;
  const folder = session.parent_id === null ? null : await kernel.get(session.parent_id);
  const owner = folder === null || folder.parent_id !== (await kernel.byUrn("sessions"))?.id ? null : await kernel.get(folder.name);
  if (owner === null || owner.type !== USER || owner.doc.off === true) return false;
  return endedAt(session, (await sessionNumbers(kernel)).idleDays, now) === null;
}

/** A30: when a session or a token was last used is written at most once a minute; using it never undoes its end. */
export async function used(kernel: KernelWriter, atom: Atom): Promise<void> {
  const now = Date.now();
  if (now - Date.parse(String(atom.doc.used)) < 60_000) return;
  const fresh = await kernel.get(atom.id);
  if (fresh === null || typeof fresh.doc.ended === "string") return;
  if (now - Date.parse(String(fresh.doc.used)) < 60_000) return;
  await kernel.update(fresh.id, { doc: { ...fresh.doc, used: iso(now) } });
}

/**
 * A7: a session ends; it is remembered as ended (A8). Whether it ended one: one that was ended
 * is left as it is, and one that lapsed is written as ended when it lapsed, so that A8 and A53
 * count from then, and a longer idle time set later does not bring it back.
 */
export async function endSession(kernel: KernelWriter, found: Atom, why: string): Promise<boolean> {
  const session = await kernel.get(found.id);
  if (session === null || typeof session.doc.ended === "string") return false;
  const lapsed = endedAt(session, (await sessionNumbers(kernel)).idleDays);
  const at = lapsed === null || Number.isNaN(lapsed) ? Date.now() : lapsed;
  await kernel.update(session.id, { doc: { ...session.doc, ended: iso(at), why } });
  return lapsed === null;
}

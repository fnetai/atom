// A browser's mark (A16): its tries of a user's name are counted apart.

import type { Id } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { digestOf, keyed, newToken, same } from "../secrets";
import { passwordOf } from "../store/passwords";
import { secondStepOf } from "../store/second-step";
import { cookieOf, type Gate, markCookieOf } from "./gate";

/** A16: a browser's mark lasts a year from the last sign-in that gave it. */
const MARK_DAYS = 365;

/**
 * A16: the mark of a browser that signed in as a user: the user, when it was given, a value
 * from the system's generator, and their HMAC (markMac), so that only Atom makes one. It is
 * not a way to sign in: it only counts the tries of that user's name apart.
 */
export async function markCookie(gate: Gate, user: Id, reader: KernelReader = gate.kernel): Promise<string> {
  const issued = String(Date.now());
  const nonce = newToken();
  const value = `${user}.${issued}.${nonce}.${await markMac(gate, user, issued, nonce, reader)}`;
  return new Bun.Cookie(markCookieOf(gate), value, { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: MARK_DAYS * 86400 }).serialize();
}

/**
 * A16: the HMAC of a mark binds it to its user, to when it was given, and to how the user signs
 * in now: its password and its second step. A new password, or a second step added or removed,
 * makes every mark given before it count as none.
 */
async function markMac(gate: Gate, user: Id, issued: string, nonce: string, reader: KernelReader = gate.kernel): Promise<string> {
  const now = await reader.reading(async tx => `${(await passwordOf(tx, user)) ?? ""}\n${(await secondStepOf(tx, user))?.doc.at ?? ""}`);
  return keyed(gate.key, "mark", `${user}\n${issued}\n${nonce}\n${digestOf(now)}`);
}

/**
 * A15, A16: what the tries of a name are counted by: the name, as typed, by its digest so that
 * a count is small; and, in a browser with a good mark of the user of that name, the marked
 * count of that user, one for all its marks, so that who tries the name elsewhere does not
 * hold those browsers out.
 */
export async function nameKey(gate: Gate, req: Request, name: string, user: Id | null, reader: KernelReader = gate.kernel): Promise<string> {
  const byName = `name ${digestOf(name)}`;
  const mark = user === null ? null : cookieOf(req, markCookieOf(gate));
  // The HMAC binds the mark to its user: a mark of another user does not hold for this one.
  const [, issued, nonce, mac] = mark?.split(".") ?? [];
  if (issued === undefined || nonce === undefined || mac === undefined || !/^\d+$/.test(issued)) return byName;
  if (!(Date.now() - Number(issued) < MARK_DAYS * 86_400_000) || !same(mac, await markMac(gate, user!, issued, nonce, reader))) return byName;
  // Every mark of a user counts as one: two counts of the name, not one for each mark.
  return `${byName} known`;
}

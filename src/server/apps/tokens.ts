// SH9, SH10, SH16: what an opening makes: a token of the user for the app, that names one atom
// and ends with the session or in twelve hours, and a key that the frame's address carries.
// An app's tokens are not counted among the user's hundred (A54): a hundred of them at most,
// the one for the same app and atom ending the one before, the oldest ending to make room.

import { type Atom, type Id } from "../../../contract/model";
import type { Kernel, KernelReader, KernelWriter } from "../../kernel/kernel";
import { digestOf, newProgramToken } from "../secrets";
import { everyOne, folderOf, iso, SESSION, TOKEN } from "../store/folders";
import { endedAt, sessionNumbers } from "../store/sessions";
import { tokenEndedAt, tokenOf } from "../store/tokens";
import { chance } from "../runs/places";
import { BUILTIN_APPS, type BuiltinAppSpec } from "./builtin";
import { appById } from "./marks";

/** SH9, SH10: an opening lasts twelve hours at most. */
export const OPEN_MS = 12 * 60 * 60_000;
/** SH10: a user holds at most so many tokens of apps. */
export const APP_TOKENS_AT_MOST = 100;
/** SH9: a frame's key, kept as its digest. */
export const FRAME = "atom.user.frame";

export interface Opened {
  token: string;
  key: string;
  ends: number;
}

/** The session a digest names, where it is on; with when it ends at the latest. */
export async function sessionOn(kernel: KernelReader, digest: string, now = Date.now()): Promise<Atom | null> {
  const session = await kernel.byUrn(`session/${digest}`);
  if (session === null || session.type !== SESSION) return null;
  return endedAt(session, (await sessionNumbers(kernel)).idleDays, now) === null ? session : null;
}

/** SH10, SH16: an app's token stands while its session is on and its app is an app. */
export async function appTokenStands(kernel: KernelReader, token: Atom, manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS): Promise<boolean> {
  const { app, session } = token.doc;
  return typeof app === "string" && typeof session === "string" && (await sessionOn(kernel, session)) !== null && (await appById(kernel, app, manifest)) !== null;
}

/**
 * SH9, SH10: a token for the app and the atom, with these permissions, and a key for its frame, both ending with the
 * session or in twelve hours. An app's token that ended is removed, and so is its frame.
 */
export async function openFor(
  kernel: KernelWriter,
  user: Id,
  session: string,
  app: Id,
  atom: Id,
  permissions: string[],
  now = Date.now(),
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<Opened> {
  const on = await sessionOn(kernel, session, now);
  const ends = Math.min(now + OPEN_MS, on === null ? now : Date.parse(String(on.doc.ends)));
  const folder = await folderOf(kernel, "tokens", user, true);
  const held: Atom[] = [];
  for (const token of await everyOne(kernel, "tokens", user, TOKEN)) {
    if (typeof token.doc.app !== "string") continue;
    // The same app on the same atom ends the one before; one that ended goes, with its frame.
    if (tokenEndedAt(token, now) !== null || !(await appTokenStands(kernel, token, manifest)) || (token.doc.app === app && token.doc.place === atom)) {
      await forget(kernel, user, token);
    } else {
      held.push(token);
    }
  }
  held.sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const token of held.slice(0, Math.max(0, held.length - APP_TOKENS_AT_MOST + 1))) await forget(kernel, user, token);
  const token = newProgramToken();
  const digest = digestOf(token);
  const made = await kernel.create({
    parent_id: folder.id,
    doc: { name: digest.slice(0, 16), type: TOKEN, label: "app", permissions, atoms: [atom], made: iso(now), used: null, ends: iso(ends), app, place: atom, session },
    urn: `token/${digest}`,
  });
  const key = chance();
  const keyDigest = digestOf(key);
  await kernel.create({ parent_id: folder.id, doc: { name: keyDigest.slice(0, 16), type: FRAME, token: made.id, app, ends: iso(ends) }, urn: `frame/${keyDigest}` });
  return { token, key, ends };
}

/** An app's token goes, and the frame made with it. */
export async function forget(kernel: KernelWriter, user: Id, token: Atom): Promise<void> {
  for (const frame of await everyOne(kernel, "tokens", user, FRAME)) if (frame.doc.token === token.id) await kernel.remove(frame.id);
  await kernel.remove(token.id);
}

/** SH9: the frame a key names, where it stands: its token on, its session on, its app an app. */
export async function frameOf(
  kernel: KernelReader,
  key: string,
  now = Date.now(),
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<{ token: Atom; app: Id } | null> {
  if (!/^[A-Za-z0-9_-]{22}$/.test(key)) return null;
  const frame = await kernel.byUrn(`frame/${digestOf(key)}`);
  if (frame === null || frame.type !== FRAME || typeof frame.doc.token !== "string") return null;
  const token = await kernel.get(frame.doc.token);
  // A frame lies beside its token, in the user's folder under `tokens`, and is of the token's app.
  if (token === null || token.type !== TOKEN || token.parent_id !== frame.parent_id || frame.doc.app !== token.doc.app) return null;
  const folder = frame.parent_id === null ? null : await kernel.get(frame.parent_id);
  if (folder === null || folder.parent_id !== (await kernel.byUrn("tokens"))?.id) return null;
  if (tokenEndedAt(token, now) !== null || !(await appTokenStands(kernel, token, manifest))) return null;
  return { token, app: frame.doc.app as Id };
}


/** SH14: whether a request carries an app's token that is on. Who it is, and whether it stands, is asked again when the request is (W10). */
export async function byApp(kernel: Kernel, req: Request): Promise<boolean> {
  const authorization = req.headers.get("authorization") ?? "";
  if (!/^bearer\s/i.test(authorization)) return false;
  const found = await kernel.reading(tx => tokenOf(tx, authorization.replace(/^bearer\s+/i, "").trim()));
  return found.state === "on" && typeof found.token.doc.app === "string";
}

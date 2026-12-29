// SH9, SH10, SH16, #297: what an opening makes: a token of the user for the app, that names one atom
// (exact single atom for built-in `mode` openings) and ends with the session or in twelve hours (or
// 10 seconds after leaving, with zero idle timers — DI14), and a key that the frame's address carries.
// Walking read tokens (`mode: "read"`) are counted in their own pool apart from edit/standard app
// tokens so walking never evicts an open editor. Up to 8 unused spare frames may be held per user.

import { PAGE_LIMIT, type Atom, type Id } from "../../../contract/model";
import type { Kernel, KernelReader, KernelWriter } from "../../kernel/kernel";
import { digestOf, newProgramToken } from "../secrets";
import { everyOne, folderOf, iso, SESSION, TOKEN } from "../store/folders";
import { endedAt, sessionNumbers } from "../store/sessions";
import { tokenEndedAt, tokenOf } from "../store/tokens";
import { chance } from "../runs/places";
import { may, type Asker } from "../asker";
import { readable } from "../atoms";
import { BUILTIN_APPS, manifestFor, type BuiltinAppSpec } from "./builtin";
import { consent } from "./consent";
import { appById } from "./marks";

/** SH9, SH10: an opening lasts twelve hours at most. */
export const OPEN_MS = 12 * 60 * 60_000;
/** #297 (SH10, DI14): a frame left by the shell ends its token 10 seconds later, checked lazily with zero timers. */
export const LEAVE_MS = 10_000;
/** SH10: a user holds at most so many edit / standard tokens of apps. */
export const APP_TOKENS_AT_MOST = 100;
/** #297 (SH10): walking read tokens (`mode: "read"`) are counted in a separate pool of at most 100. */
export const APP_READ_TOKENS_AT_MOST = 100;
/** #297 (SH9): a user holds at most 8 unused spare frames (shared across tabs); the oldest goes. */
export const SPARE_FRAMES_AT_MOST = 8;
/** SH9: a frame's key, kept as its digest. */
export const FRAME = "atom.user.frame";

const FRAME_URL_RE = /^\/api\/v1\/apps\/([^/]+)\/frames\/([A-Za-z0-9_-]{22})\/$/;
const FRAME_KEY_RE = /^[A-Za-z0-9_-]{22}$/;

export interface Opened {
  token: string;
  key: string;
  ends: number;
}

export interface SpareFrame {
  key: string;
  ends: number;
}

export interface PendingConsent {
  place: Id;
  grants: string[];
}

export interface OpenTokenOptions {
  /** #297: when true, token reaches this exact atom alone (not descendants) and does not evict same-(app, atom) tokens. */
  exact?: boolean;
  /** #297: `"read"` enters the separate walking read pool; `"edit"` enters the standard/edit pool. */
  mode?: "read" | "edit";
  /** #297: optional spare frame key to bind to the new token in the same transaction. */
  spareKey?: string | null;
  /** SH13: consent shown to the user, kept pending on this token atom until `POST /api/v1/apps/keep`. */
  pendingConsent?: PendingConsent;
}

/** Parses `/api/v1/apps/<appId>/frames/<key>/` into `{ appId, key }`, or `null` if malformed. */
export function parseFrameUrl(frame: string): { appId: Id; key: string } | null {
  const m = FRAME_URL_RE.exec(frame);
  if (m === null) return null;
  return { appId: m[1]!, key: m[2]! };
}

/** The session a digest names, where it is on; with when it ends at the latest. */
export async function sessionOn(kernel: KernelReader, digest: string, now = Date.now()): Promise<Atom | null> {
  const session = await kernel.byUrn(`session/${digest}`);
  if (session === null || session.type !== SESSION) return null;
  return endedAt(session, (await sessionNumbers(kernel)).idleDays, now) === null ? session : null;
}

/** SH10, SH16: an app's token stands while its session is on, its app is an app, and its user still holds `atom.get` on the app's entry. */
export async function appTokenStands(
  kernel: KernelReader,
  token: Atom,
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
  now = Date.now(),
): Promise<boolean> {
  const { app, session } = token.doc;
  if (typeof app !== "string" || typeof session !== "string") return false;
  if ((await sessionOn(kernel, session, now)) === null) return false;
  const foundApp = await appById(kernel, app, manifest);
  if (foundApp === null) return false;
  const folder = token.parent_id === null ? null : await kernel.get(token.parent_id);
  return folder !== null && (await may(kernel, { user: folder.name, how: "session" }, "atom.get", foundApp.entry.id));
}

/** Reads every token and frame in `folderId` in a single paginated scan (avoiding N+1 per-token folder rescans). */
async function scanTokenFolder(
  kernel: KernelReader,
  folderId: Id,
): Promise<{ appTokens: Atom[]; framesByToken: Map<Id, Atom[]>; spareFrames: Atom[] }> {
  const appTokens: Atom[] = [];
  const framesByToken = new Map<Id, Atom[]>();
  const spareFrames: Atom[] = [];
  for (let after: string | undefined; ; ) {
    const page = await kernel.children(folderId, { limit: PAGE_LIMIT, ...(after === undefined ? {} : { after }) });
    for (const atom of page.atoms) {
      if (atom.type === TOKEN && typeof atom.doc.app === "string") {
        appTokens.push(atom);
      } else if (atom.type === FRAME) {
        if (typeof atom.doc.token === "string") {
          let list = framesByToken.get(atom.doc.token);
          if (list === undefined) {
            list = [];
            framesByToken.set(atom.doc.token, list);
          }
          list.push(atom);
        } else if (atom.doc.spare === true && atom.doc.token === null) {
          spareFrames.push(atom);
        }
      }
    }
    if (page.next === null) break;
    after = page.next;
  }
  return { appTokens, framesByToken, spareFrames };
}

/** Cached session/app liveness helper for scanning full 100+100 token pools in O(distinct sessions + apps) reads. */
function makeStandCache(kernel: KernelReader, now: number, manifest: readonly BuiltinAppSpec[], user: Id) {
  const sessions = new Map<string, boolean>();
  const apps = new Map<string, boolean>();
  let idleDaysCache: number | undefined;
  const checkSession = async (digest: string): Promise<boolean> => {
    const hit = sessions.get(digest);
    if (hit !== undefined) return hit;
    const s = await kernel.byUrn(`session/${digest}`);
    if (s === null || s.type !== SESSION) {
      sessions.set(digest, false);
      return false;
    }
    if (idleDaysCache === undefined) idleDaysCache = (await sessionNumbers(kernel)).idleDays;
    const ok = endedAt(s, idleDaysCache, now) === null;
    sessions.set(digest, ok);
    return ok;
  };
  const checkApp = async (appId: string): Promise<boolean> => {
    const hit = apps.get(appId);
    if (hit !== undefined) return hit;
    const foundApp = await appById(kernel, appId, manifest);
    const ok = foundApp !== null && (await may(kernel, { user, how: "session" }, "atom.get", foundApp.entry.id));
    apps.set(appId, ok);
    return ok;
  };
  return {
    tokenStands: async (token: Atom): Promise<boolean> => {
      const { app, session } = token.doc;
      if (typeof app !== "string" || typeof session !== "string") return false;
      return (await checkSession(session)) && (await checkApp(app));
    },
    spareStands: async (frame: Atom): Promise<boolean> => {
      const { app, session, ends } = frame.doc;
      if (typeof app !== "string" || typeof session !== "string" || typeof ends !== "string") return false;
      const endMs = Date.parse(ends);
      if (!Number.isFinite(endMs) || endMs <= now) return false;
      return (await checkSession(session)) && (await checkApp(app));
    },
  };
}

/**
 * SH9, SH10, #297: a token for the app and the atom, with these permissions, and a key for its frame
 * (binding `opts.spareKey` in the same transaction when still valid, else minting a fresh key),
 * both ending with the session or in twelve hours. Walking read tokens (`mode: "read"`) are counted
 * in their own pool apart from edit/standard tokens; `exact` tokens never replace another tab's token
 * on the same `(app, atom)`.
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
  opts: OpenTokenOptions = {},
): Promise<Opened> {
  const on = await sessionOn(kernel, session, now);
  const ends = Math.min(now + OPEN_MS, on === null ? now : Date.parse(String(on.doc.ends)));
  const folder = await folderOf(kernel, "tokens", user, true);
  const { appTokens, framesByToken } = await scanTokenFolder(kernel, folder.id);
  const cache = makeStandCache(kernel, now, manifest, user);

  const removeTokenAndFrames = async (tok: Atom) => {
    for (const f of framesByToken.get(tok.id) ?? []) await kernel.remove(f.id);
    await kernel.remove(tok.id);
  };

  const isReadPool = opts.mode === "read";
  const samePoolHeld: Atom[] = [];
  for (const token of appTokens) {
    const expiredOrDead = tokenEndedAt(token, now) !== null || !(await cache.tokenStands(token));
    // SH10: for `mode` ("read" / "edit") tokens, keep other tabs' tokens on the same `(app, atom)` alive;
    // for legacy omitted-`mode` tokens, preserve the rule replacing an earlier omitted-`mode` token on the same `(app, atom)`.
    const replacedLegacy =
      opts.mode === undefined &&
      token.doc.mode === undefined &&
      token.doc.app === app &&
      token.doc.place === atom;
    if (expiredOrDead || replacedLegacy) {
      await removeTokenAndFrames(token);
      continue;
    }
    const tokenIsRead = token.doc.mode === "read";
    if (tokenIsRead === isReadPool) {
      samePoolHeld.push(token);
    }
  }

  const cap = isReadPool ? APP_READ_TOKENS_AT_MOST : APP_TOKENS_AT_MOST;
  if (samePoolHeld.length >= cap) {
    samePoolHeld.sort((a, b) => String(a.doc.made ?? a.created_at).localeCompare(String(b.doc.made ?? b.created_at)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const token of samePoolHeld.slice(0, samePoolHeld.length - cap + 1)) {
      await removeTokenAndFrames(token);
    }
  }

  const token = newProgramToken();
  const digest = digestOf(token);
  const made = await kernel.create({
    parent_id: folder.id,
    doc: {
      name: digest.slice(0, 16),
      type: TOKEN,
      label: "app",
      permissions,
      atoms: [atom],
      ...(opts.exact === true ? { exact: true } : {}),
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts.pendingConsent !== undefined ? { pending_consent: { place: opts.pendingConsent.place, grants: [...opts.pendingConsent.grants] } } : {}),
      made: iso(now),
      used: null,
      ends: iso(ends),
      app,
      place: atom,
      session,
    },
    urn: `token/${digest}`,
  });

  // SH9: if caller supplied a still-valid unused spare frame of this session & app, bind it atomically.
  if (typeof opts.spareKey === "string" && FRAME_KEY_RE.test(opts.spareKey)) {
    const spareFrame = await kernel.byUrn(`frame/${digestOf(opts.spareKey)}`);
    if (
      spareFrame !== null &&
      spareFrame.type === FRAME &&
      spareFrame.parent_id === folder.id &&
      spareFrame.doc.spare === true &&
      spareFrame.doc.token === null &&
      spareFrame.doc.app === app &&
      spareFrame.doc.session === session &&
      typeof spareFrame.doc.ends === "string" &&
      Date.parse(spareFrame.doc.ends) > now
    ) {
      await kernel.update(spareFrame.id, {
        doc: {
          name: spareFrame.name,
          type: FRAME,
          token: made.id,
          app,
          ends: iso(ends),
        },
      });
      return { token, key: opts.spareKey, ends };
    }
  }

  const key = chance();
  const keyDigest = digestOf(key);
  await kernel.create({
    parent_id: folder.id,
    doc: { name: keyDigest.slice(0, 16), type: FRAME, token: made.id, app, ends: iso(ends) },
    urn: `frame/${keyDigest}`,
  });
  return { token, key, ends };
}

/**
 * #297 (SH9): mints an unused spare frame for a verified shipped built-in app, without creating a token.
 * Caps unused spares at 8 per user (shared across tabs), evicting the oldest unused spare first.
 */
export async function spareFor(
  kernel: KernelWriter,
  user: Id,
  session: string,
  app: Id,
  now = Date.now(),
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<SpareFrame> {
  const on = await sessionOn(kernel, session, now);
  const ends = Math.min(now + OPEN_MS, on === null ? now : Date.parse(String(on.doc.ends)));
  const folder = await folderOf(kernel, "tokens", user, true);
  const { spareFrames } = await scanTokenFolder(kernel, folder.id);
  const cache = makeStandCache(kernel, now, manifest, user);

  const liveSpares: Atom[] = [];
  for (const sf of spareFrames) {
    if (!(await cache.spareStands(sf))) {
      await kernel.remove(sf.id);
    } else {
      liveSpares.push(sf);
    }
  }
  if (liveSpares.length >= SPARE_FRAMES_AT_MOST) {
    liveSpares.sort((a, b) => String(a.doc.made ?? a.created_at).localeCompare(String(b.doc.made ?? b.created_at)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const old of liveSpares.slice(0, liveSpares.length - SPARE_FRAMES_AT_MOST + 1)) {
      await kernel.remove(old.id);
    }
  }

  const key = chance();
  const keyDigest = digestOf(key);
  await kernel.create({
    parent_id: folder.id,
    doc: { name: keyDigest.slice(0, 16), type: FRAME, token: null, app, session, spare: true, made: iso(now), ends: iso(ends) },
    urn: `frame/${keyDigest}`,
  });
  return { key, ends };
}

/**
 * #297 (SH10, DI14): called when the shell discards a frame.
 * - Unused spare frame: removed immediately.
 * - Bound frame (read or edit): clamps `ends` on both the token and frame to `min(ends, now + 10 s)`
 *   without touching any other token and without any server idle timer.
 */
export async function leaveFrame(
  kernel: KernelWriter,
  user: Id,
  session: string,
  frameKey: string,
  now = Date.now(),
): Promise<boolean> {
  if (!FRAME_KEY_RE.test(frameKey)) return false;
  const folder = await folderOf(kernel, "tokens", user, false);
  if (folder === null) return false;
  const frame = await kernel.byUrn(`frame/${digestOf(frameKey)}`);
  if (frame === null || frame.type !== FRAME || frame.parent_id !== folder.id) return false;

  if (frame.doc.spare === true && frame.doc.token === null) {
    if (frame.doc.session !== session) return false;
    await kernel.remove(frame.id);
    return true;
  }

  if (typeof frame.doc.token !== "string") return false;
  const token = await kernel.get(frame.doc.token);
  if (token === null || token.type !== TOKEN || token.parent_id !== folder.id || token.doc.session !== session) return false;

  const hasPending = token.doc.pending_consent !== undefined;
  const curEnds = typeof token.doc.ends === "string" ? Date.parse(token.doc.ends) : now;
  const nextEnds = Math.min(Number.isFinite(curEnds) ? curEnds : now, now + LEAVE_MS);
  const shortenEnds = !Number.isFinite(curEnds) || nextEnds < curEnds;
  if (shortenEnds || hasPending) {
    const { pending_consent: _drop, ...rest } = token.doc;
    const endsIso = iso(nextEnds);
    await kernel.update(token.id, { doc: shortenEnds ? { ...rest, ends: endsIso } : rest });
    if (shortenEnds) {
      await kernel.update(frame.id, { doc: { ...frame.doc, ends: endsIso } });
    }
  }
  return true;
}

/**
 * SH13: commits a token's pending consent atomically when the user sees the app (`POST /api/v1/apps/keep`).
 * Always clears `pending_consent` when the frame belongs to this session and user; writes `app.consent`
 * only when the token stands, the app is still allowed and holds nothing beyond the pending grants,
 * and the consented place can still be read. Idempotent when repeated or with nothing pending.
 */
export async function keepFrameConsent(
  kernel: KernelWriter,
  asker: Asker,
  session: string,
  expectedAppId: Id,
  frameKey: string,
  now = Date.now(),
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<boolean> {
  if (!FRAME_KEY_RE.test(frameKey)) return false;
  const folder = await folderOf(kernel, "tokens", asker.user, false);
  if (folder === null) return false;
  const frame = await kernel.byUrn(`frame/${digestOf(frameKey)}`);
  if (frame === null || frame.type !== FRAME || frame.parent_id !== folder.id || frame.doc.app !== expectedAppId) return false;
  if (typeof frame.doc.token !== "string") return false;
  const token = await kernel.get(frame.doc.token);
  if (
    token === null ||
    token.type !== TOKEN ||
    token.parent_id !== folder.id ||
    token.doc.session !== session ||
    token.doc.app !== expectedAppId ||
    tokenEndedAt(token, now) !== null
  ) {
    return false;
  }

  const rawPending = token.doc.pending_consent;
  if (rawPending === undefined) return true;

  const { pending_consent: _drop, ...rest } = token.doc;
  await kernel.update(token.id, { doc: rest });

  if (
    typeof rawPending !== "object" ||
    rawPending === null ||
    Array.isArray(rawPending) ||
    typeof (rawPending as { place?: unknown }).place !== "string" ||
    !Array.isArray((rawPending as { grants?: unknown }).grants) ||
    !(rawPending as { grants: unknown[] }).grants.every(g => typeof g === "string")
  ) {
    return true;
  }
  const pendingPlace = (rawPending as { place: Id }).place;
  const pendingGrants = (rawPending as { grants: string[] }).grants;

  if (!(await appTokenStands(kernel, token, manifest, now))) return true;
  const app = await appById(kernel, expectedAppId, manifest);
  if (app === null || !(await may(kernel, asker, "atom.get", app.entry.id))) return true;
  if (!app.let.grants.every(g => pendingGrants.includes(g))) return true;
  if ((await readable(kernel, asker, await kernel.get(pendingPlace))) === null) return true;

  await consent(kernel, asker.user, app, pendingPlace);
  return true;
}

/** An app's token goes, and the frame made with it. */
export async function forget(kernel: KernelWriter, user: Id, token: Atom): Promise<void> {
  for (const frame of await everyOne(kernel, "tokens", user, FRAME)) if (frame.doc.token === token.id) await kernel.remove(frame.id);
  await kernel.remove(token.id);
}

/** SH15: ends every opening (token and frame, exact or not) of `markIds` belonging to `user` across all sessions. */
export async function forgetUserAppTokens(kernel: KernelWriter, user: Id, markIds: readonly Id[]): Promise<void> {
  if (markIds.length === 0) return;
  const markSet = new Set<string>(markIds);
  for (const token of await everyOne(kernel, "tokens", user, TOKEN)) {
    if (typeof token.doc.app === "string" && markSet.has(token.doc.app)) {
      await forget(kernel, user, token);
    }
  }
}

/** SH15: clears `pending_consent` on tokens of `markIds` belonging to `user` without ending them (for built-in apps). */
export async function clearUserAppPendingConsents(kernel: KernelWriter, user: Id, markIds: readonly Id[]): Promise<void> {
  if (markIds.length === 0) return;
  const markSet = new Set<string>(markIds);
  for (const token of await everyOne(kernel, "tokens", user, TOKEN)) {
    if (typeof token.doc.app === "string" && markSet.has(token.doc.app) && token.doc.pending_consent !== undefined) {
      const { pending_consent: _drop, ...rest } = token.doc;
      await kernel.update(token.id, { doc: rest });
    }
  }
}

/** SH9, #297: the frame a key names, where it stands (bound to a live token, or an active unused spare): its session on, its app an app. */
export async function frameOf(
  kernel: KernelReader,
  key: string,
  now = Date.now(),
  manifest: readonly BuiltinAppSpec[] = BUILTIN_APPS,
): Promise<{ token: Atom | null; app: Id; spare: boolean } | null> {
  if (!FRAME_KEY_RE.test(key)) return null;
  const frame = await kernel.byUrn(`frame/${digestOf(key)}`);
  if (frame === null || frame.type !== FRAME || typeof frame.doc.app !== "string") return null;
  const folder = frame.parent_id === null ? null : await kernel.get(frame.parent_id);
  if (folder === null || folder.parent_id !== (await kernel.byUrn("tokens"))?.id) return null;

  if (frame.doc.spare === true && frame.doc.token === null) {
    const session = frame.doc.session;
    const ends = frame.doc.ends;
    if (typeof session !== "string" || typeof ends !== "string") return null;
    const endMs = Date.parse(ends);
    if (!Number.isFinite(endMs) || endMs <= now) return null;
    if ((await sessionOn(kernel, session, now)) === null) return null;
    const foundApp = await appById(kernel, frame.doc.app, manifest);
    if (foundApp === null || !(await may(kernel, { user: folder.name, how: "session" }, "atom.get", foundApp.entry.id))) return null;
    return { token: null, app: frame.doc.app as Id, spare: true };
  }

  if (typeof frame.doc.token !== "string") return null;
  const token = await kernel.get(frame.doc.token);
  // A frame lies beside its token, in the user's folder under `tokens`, and is of the token's app.
  if (token === null || token.type !== TOKEN || token.parent_id !== frame.parent_id || frame.doc.app !== token.doc.app) return null;
  if (tokenEndedAt(token, now) !== null || !(await appTokenStands(kernel, token, manifest, now))) return null;
  return { token, app: frame.doc.app as Id, spare: false };
}

/** SH14: whether a request carries an app's token that is on. Who it is, and whether it stands, is asked again when the request is (W10). */
export async function byApp(kernel: Kernel, req: Request, now = Date.now()): Promise<boolean> {
  const authorization = req.headers.get("authorization") ?? "";
  if (!/^bearer\s/i.test(authorization)) return false;
  const found = await kernel.reading(tx => tokenOf(tx, authorization.replace(/^bearer\s+/i, "").trim(), now));
  return found.state === "on" && typeof found.token.doc.app === "string";
}

/**
 * #297 (SH10, SH14): whether a request carries an active app edit token (`mode: "edit"`,
 * holding `atom.edit`) opened strictly on `atomId` (never a descendant, for outside apps too).
 */
export async function byAppDraft(kernel: Kernel, req: Request, atomId: Id, now = Date.now()): Promise<boolean> {
  const authorization = req.headers.get("authorization") ?? "";
  if (!/^bearer\s/i.test(authorization)) return false;
  const raw = authorization.replace(/^bearer\s+/i, "").trim();
  const manifest = manifestFor(kernel);
  return await kernel.reading(async tx => {
    const found = await tokenOf(tx, raw, now);
    if (found.state !== "on") return false;
    const doc = found.token.doc;
    if (typeof doc.app !== "string" || doc.mode !== "edit" || doc.place !== atomId) return false;
    if (!Array.isArray(doc.permissions) || !doc.permissions.includes("atom.edit")) return false;
    return await appTokenStands(tx, found.token, manifest, now);
  });
}

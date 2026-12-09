// What is a user's own, and what the administrators see of it (who-is-asking.md): a user's
// sessions, tokens and ways, seen as A35 allows and ended (A29, A30); a token for programs
// (A31 to A33), and a new password, with proof of the one who asks (A27), ending the other
// sessions (A28).

import { AtomError, type Atom, type Id, type JsonObject } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import {
  checkPassword,
  confirmApp,
  keepPendingApp,
  newRecovery,
  pendingApp,
  RECOVERY,
  keepPasskey,
  PASSKEY,
  passkeyIdsOf,
  removeSecondStep,
  secondStepOf,
  takeStep,
  TOTP,
  endedAt,
  endSession,
  endToken,
  everyOne,
  folderOf,
  hashOf,
  keepPassword,
  makeToken,
  passwordHolds,
  passwordOf,
  PASSWORD,
  SESSION,
  sessionNumbers,
  TOKEN,
  TOKEN_DAYS_AT_MOST,
  tokenEndedAt,
  type TokenSpec,
} from "./accounts";
import { may, type Asker } from "./asker";
import { readable } from "./atoms";
import { bodyOf, OTHER_BODY_LIMIT } from "./changes";
import { addressOf, answer, type Routes } from "./serve";
import { ALGORITHMS, madePasskey, relyingPartyOf } from "./passkeys";
import { askerOf, bytesOf, guarded, nameKey, newChallenge, passkeysOn, takeChallenge, type Gate } from "./signin";
import { base32, newTotpSecret, totpStep } from "./steps";
import { addressKey, triesOf } from "./throttle";

/** A32: a token lasts this long unless it is made to end sooner or later. */
const TOKEN_DAYS = 90;


export function yourRoutes(gate: Gate): Routes {
  const { kernel } = gate;
  /** A34: what changes how one signs in, or ends sessions or tokens, needs a session; W11: and is Atom's own. */
  const withSession = (req: Request, change: boolean): Asker => {
    const asker = askerOf(gate, req);
    if (asker.how !== "session") throw new AtomError("session.unknown");
    if (change) guarded(gate, req, asker);
    return asker;
  };

  return {
    "/api/v1/me/sessions": {
      GET: req => {
        const asker = withSession(req, false);
        return kernel.reading(() => answer({ sessions: sessionsOf(kernel, asker.user, asker.session) }));
      },
      DELETE: req => {
        const asker = withSession(req, true);
        // A30: every session but this one; A29: with everywhere, this one too, and every token.
        const everywhere = new URL(req.url).searchParams.get("everywhere") === "yes";
        const ended = kernel.transaction(() => {
          const sessions = endAll(kernel, asker.user, everywhere ? null : asker.session!, everywhere ? "ended everywhere" : "ended by its user");
          return everywhere ? { ended: sessions, tokens: endTokens(kernel, asker.user, "ended everywhere") } : { ended: sessions };
        });
        return answer(ended, 200, everywhere ? { "Set-Cookie": clearedCookie(gate) } : {});
      },
    },
    "/api/v1/me/sessions/:id": {
      DELETE: (req, { id }) => {
        const asker = withSession(req, true);
        const { count, self } = kernel.transaction(() => {
          const session = own(kernel, "sessions", SESSION, asker.user, id!);
          if (session === null) throw new AtomError("atom.not_found");
          const count = endSession(kernel, session, "ended by its user") ? 1 : 0;
          return { count, self: session.urn === `session/${asker.session}` };
        });
        return answer({ ended: count }, 200, self ? { "Set-Cookie": clearedCookie(gate) } : {});
      },
    },
    "/api/v1/me/tokens": {
      GET: req => {
        const asker = withSession(req, false);
        return kernel.reading(() => answer({ tokens: tokensOf(kernel, asker.user) }));
      },
      // A31 to A33, A27: a token, shown once, with proof of the one who asks.
      POST: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        kernel.reading(() => tokenSpec(kernel, asker, body));
        await proven(gate, req, asker.user, body);
        const { token, atom } = kernel.transaction(() => makeToken(kernel, asker.user, tokenSpec(kernel, asker, body)));
        return answer({ token, ...shownToken(atom) }, 201);
      },
    },
    "/api/v1/me/tokens/:id": {
      DELETE: (req, { id }) => {
        const asker = withSession(req, true);
        const count = kernel.transaction(() => {
          const token = own(kernel, "tokens", TOKEN, asker.user, id!);
          if (token === null) throw new AtomError("atom.not_found");
          return endToken(kernel, token, "ended by its user") ? 1 : 0;
        });
        return answer({ ended: count });
      },
    },
    "/api/v1/me/ways": {
      GET: req => {
        const asker = withSession(req, false);
        return kernel.reading(() => answer({ ways: waysOf(kernel, asker.user) }));
      },
    },
    // A21, A22, A27: an authenticator app as the second step, added with proof and confirmed by a code of it.
    "/api/v1/me/ways/app": {
      POST: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        // A44: the second step that is off is not added; one a user has is still asked.
        const ways = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc.ways) as { totp?: unknown } | undefined;
        if (ways?.totp !== true) throw new AtomError("sign_in.way_off");
        await proven(gate, req, asker.user, body);
        const secret = newTotpSecret();
        kernel.transaction(() => keepPendingApp(kernel, gate.key, asker.user, secret));
        const name = kernel.reading(() => kernel.get(asker.user)!.name);
        const issuer = `Atom ${new URL(gate.origin).host}`;
        const uri = `otpauth://totp/${encodeURIComponent(`${issuer}:${name}`)}?secret=${base32(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
        return answer({ secret: base32(secret), uri }, 201);
      },
    },
    "/api/v1/me/ways/app/confirm": {
      POST: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const code = typeof body.code === "string" ? body.code.trim() : "";
        // A44: nor confirmed once the second step is off.
        const ways = kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc.ways) as { totp?: unknown } | undefined;
        if (ways?.totp !== true) throw new AtomError("sign_in.way_off");
        const counted = countTry(gate, req, asker.user);
        const codes = kernel.transaction(() => {
          const secret = pendingApp(kernel, gate.key, asker.user);
          if (secret === null) throw new AtomError("atom.not_found");
          const step = totpStep(secret, code, 0);
          if (step === null) throw new AtomError("sign_in.refused");
          return confirmApp(kernel, gate.key, asker.user, secret, step);
        });
        counted();
        return answer({ recovery: codes });
      },
    },
    "/api/v1/me/ways/recovery": {
      POST: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        if (kernel.reading(() => secondStepOf(kernel, asker.user)) === null) throw new AtomError("atom.not_found");
        await proven(gate, req, asker.user, body);
        return answer({ recovery: kernel.transaction(() => newRecovery(kernel, asker.user)) });
      },
    },
    "/api/v1/me/ways/:id": {
      DELETE: async (req, { id }) => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        kernel.reading(() => appOf(kernel, asker.user, id!));
        await proven(gate, req, asker.user, body);
        return answer({ removed: kernel.transaction(() => removeWay(kernel, asker.user, id!)) });
      },
    },
    "/api/v1/users/:id/ways/:way": {
      DELETE: async (req, { id, way }) => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const user = kernel.reading(() => {
          const user = userFor(kernel, asker, id!);
          mayOn(kernel, asker, "system.edit", "sign-in");
          appOf(kernel, user.id, way!);
          return user.id;
        });
        // A27: proof of the one who asks.
        await proven(gate, req, asker.user, body);
        return answer({ removed: kernel.transaction(() => removeWay(kernel, user, way!)) });
      },
    },
    // A18 to A20, A27: a passkey, added with proof, for a challenge bound to the user and the session.
    "/api/v1/me/ways/passkey/options": {
      POST: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        passkeysOn(gate, req);
        await proven(gate, req, asker.user, body);
        const challenge = newChallenge(gate, { purpose: "add", until: 0, user: asker.user, session: asker.session });
        const { name, existing } = kernel.reading(() => ({ name: kernel.get(asker.user)!.name, existing: passkeyIdsOf(kernel, asker.user) }));
        return answer({
          challenge,
          rp: { id: relyingPartyOf(gate.origin), name: "Atom" },
          user: { id: Buffer.from(asker.user).toString("base64url"), name, displayName: name },
          pubKeyCredParams: ALGORITHMS.map(alg => ({ type: "public-key", alg })),
          // A18: only passkeys the device finds by itself; A19: the user verified by it.
          authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
          attestation: "none",
          timeout: 5 * 60_000,
          excludeCredentials: existing.map(id => ({ type: "public-key", id })),
        });
      },
    },
    "/api/v1/me/ways/passkey": {
      POST: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        passkeysOn(gate, req);
        const label = body.name === undefined ? "a passkey" : body.name;
        if (typeof label !== "string" || label.trim() === "" || [...label].length > 100) throw new AtomError("input.invalid", "name: 1 to 100 characters");
        const response = (body.response ?? {}) as Record<string, unknown>;
        const clientDataJSON = bytesOf(response.clientDataJSON);
        const entry = takeChallenge(gate, clientDataJSON);
        if (entry.user !== asker.user || entry.session !== asker.session) throw new AtomError("sign_in.refused");
        const made = await madePasskey({ clientDataJSON, attestationObject: bytesOf(response.attestationObject) }, gate.origin);
        const kept = kernel.transaction(() => keepPasskey(kernel, asker.user, { ...made, label }));
        return answer({ id: kept.id, kind: "passkey", name: label }, 201);
      },
    },
    "/api/v1/me/password": {
      PUT: async req => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        const password = checkPassword(body.password);
        await proven(gate, req, asker.user, body);
        const hash = await hashOf(gate.key, password);
        return answer(kernel.transaction(() => newPassword(kernel, asker.user, hash, asker.session ?? null)));
      },
    },
    "/api/v1/users/:id/sign-in": {
      GET: (req, { id }) => {
        // A34: what is in the folders of signing in is seen with a session, as one's own is.
        const asker = withSession(req, false);
        return kernel.reading(() => {
          const user = userFor(kernel, asker, id!);
          mayOn(kernel, asker, "system.get", "sign-in");
          mayOn(kernel, asker, "system.get", "sessions");
          mayOn(kernel, asker, "system.get", "tokens");
          return answer({ ways: waysOf(kernel, user.id), sessions: sessionsOf(kernel, user.id, asker.session), tokens: tokensOf(kernel, user.id) });
        });
      },
    },
    "/api/v1/users/:id/sessions": {
      DELETE: (req, { id }) => {
        const asker = withSession(req, true);
        const ended = kernel.transaction(() => {
          const user = userFor(kernel, asker, id!);
          mayOn(kernel, asker, "system.edit", "sessions");
          return endAll(kernel, user.id, user.id === asker.user ? (asker.session ?? null) : null, "ended by an administrator");
        });
        return answer({ ended });
      },
    },
    "/api/v1/users/:id/tokens": {
      DELETE: (req, { id }) => {
        const asker = withSession(req, true);
        const ended = kernel.transaction(() => {
          const user = userFor(kernel, asker, id!);
          mayOn(kernel, asker, "system.edit", "tokens");
          return endTokens(kernel, user.id, "ended by an administrator");
        });
        return answer({ ended });
      },
    },
    "/api/v1/users/:id/password": {
      PUT: async (req, { id }) => {
        const asker = withSession(req, true);
        const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
        kernel.reading(() => {
          userFor(kernel, asker, id!);
          mayOn(kernel, asker, "system.edit", "sign-in");
        });
        const password = checkPassword(body.password);
        // A27: proof of the one who asks, not of the user whose password it is.
        await proven(gate, req, asker.user, body);
        const hash = await hashOf(gate.key, password);
        return answer(
          kernel.transaction(() => {
            const user = userFor(kernel, asker, id!);
            mayOn(kernel, asker, "system.edit", "sign-in");
            return newPassword(kernel, user.id, hash, user.id === asker.user ? (asker.session ?? null) : null);
          }),
        );
      },
    },
  };
}

/**
 * A28: a new password ends the user's other sessions, `keep` (the digest of one) kept; tokens
 * stay, and the answer lists those made since the password before.
 */
function newPassword(kernel: Kernel, user: Id, hash: string, keep: string | null) {
  const before = folderOf(kernel, "sign-in", user, false);
  const was = before === null ? null : kernel.child(before.id, "password");
  const since = was === null ? -Infinity : Date.parse(String(was.doc.at));
  // A28, A18: and the passkeys added since, which a new password does not end either.
  const passkeys = (before === null ? [] : kernel.children(before.id, { limit: 1000 }).atoms)
    .filter(way => way.type === PASSKEY && !(Date.parse(String(way.doc.at)) < since))
    .map(way => ({ id: way.id, name: way.doc.label, at: way.doc.at }));
  keepPassword(kernel, user, hash);
  const ended = endAll(kernel, user, keep, "a new password");
  const tokens = tokensOf(kernel, user)
    .filter(token => !(Date.parse(String(token.made)) < since))
    .map(token => ({ id: token.id, name: token.name, made: token.made }));
  return { ended, tokens, passkeys };
}

/**
 * A27: the proof that the one who asks is who it says, in the same request: what signs it in,
 * its current password and, when it has a second step, a code of it (`code`). Without it,
 * `sign_in.again`; a wrong one counts under A15, by the user and by the address.
 */
async function proven(gate: Gate, req: Request, user: Id, body: JsonObject): Promise<void> {
  const current = body.current;
  const { kernel } = gate;
  const tries = triesOf(kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc));
  const byAddress = `address ${addressKey(addressOf(req))}`;
  // Counted with the tries of signing in as that user: guessing its password one way or the other is one count.
  const byUser = kernel.reading(() => nameKey(gate, req, kernel.get(user)?.name ?? user, user));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  const hash = kernel.reading(() => passwordOf(kernel, user));
  const held = await gate.atOnce.run(() => passwordHolds(gate.key, hash, typeof current === "string" ? current : ""));
  if (!held) throw new AtomError("sign_in.again");
  // A27, A21: for a user with a second step, the proof is what signs it in: the step too.
  if (kernel.reading(() => secondStepOf(kernel, user)) !== null) {
    const code = typeof body.code === "string" ? body.code : "";
    if (kernel.transaction(() => takeStep(kernel, gate.key, user, code)) === null) throw new AtomError("sign_in.again");
  }
  gate.names.clear(byUser);
  gate.addresses.succeeded(byAddress);
}

/**
 * A22, A15: a try of a code that is not a proof of A27, counted as one: by the user and by
 * the address. What it gives clears the user's count once the try held.
 */
function countTry(gate: Gate, req: Request, user: Id): () => void {
  const { kernel } = gate;
  const tries = triesOf(kernel.reading(() => kernel.byUrn("settings/sign-in")?.doc));
  const byAddress = `address ${addressKey(addressOf(req))}`;
  const byUser = kernel.reading(() => nameKey(gate, req, kernel.get(user)?.name ?? user, user));
  gate.addresses.begin(byAddress, tries);
  gate.names.begin(byUser, tries);
  return () => {
    gate.names.clear(byUser);
    gate.addresses.succeeded(byAddress);
  };
}

/** A21, A18: a way of a user that removing a way removes, by its id: its app or one of its passkeys; else not there, or not removed this way. */
function appOf(kernel: Kernel, user: Id, id: Id): Atom {
  const folder = folderOf(kernel, "sign-in", user, false);
  const way = kernel.get(id);
  if (folder === null || way === null || way.parent_id !== folder.id || way.doc.pending === true) throw new AtomError("atom.not_found");
  if (way.type !== TOTP && way.type !== PASSKEY) throw new AtomError("input.invalid", "only an app or a passkey is removed this way: a password is set again, and recovery codes are asked for anew");
  return way;
}

/** Whether the way was there: an app goes with its recovery codes (A21), a passkey alone (A18). */
function removeWay(kernel: Kernel, user: Id, id: Id): boolean {
  const way = kernel.get(id);
  if (way === null) return false;
  if (way.type === PASSKEY) {
    appOf(kernel, user, id);
    kernel.remove(id);
    return true;
  }
  return removeSecondStep(kernel, user);
}

/** W3: the user named, as an atom the one who asks may read; else not there. */
function userFor(kernel: Kernel, asker: Asker, id: Id): Atom {
  const user = readable(kernel, asker, kernel.get(id));
  if (user === null || user.type !== "atom.user" || user.parent_id !== kernel.byUrn("users")?.id) throw new AtomError("atom.not_found");
  return user;
}

/** W4, A33: the permission on the folder of signing in it is asked on, or permission.denied with it. */
function mayOn(kernel: Kernel, asker: Asker, permission: string, urn: "sign-in" | "sessions" | "tokens"): void {
  const folder = kernel.byUrn(urn)!;
  if (!may(kernel, asker, permission, folder.id)) throw new AtomError("permission.denied", permission);
}

/** A32, A33, A35: a user's tokens that are on, as their names, what they may do, and when. */
function tokensOf(kernel: Kernel, user: Id) {
  const off = kernel.get(user)?.doc.off === true;
  return everyOne(kernel, "tokens", user, TOKEN)
    .filter(token => !off && tokenEndedAt(token) === null)
    .map(shownToken);
}

function shownToken(token: Atom) {
  const { label, permissions, atoms, made, used, ends } = token.doc;
  return { id: token.id, name: label, permissions, atoms, made, used, ends };
}

/** A31 to A33: what a new token may do, as the body says it; the user has to be able to read every atom it names. */
function tokenSpec(kernel: Kernel, asker: Asker, body: JsonObject): TokenSpec {
  const { name, permissions, atoms, days } = body;
  if (typeof name !== "string" || name.trim() === "" || [...name].length > 100) throw new AtomError("input.invalid", "name: 1 to 100 characters");
  if (!Array.isArray(permissions) || permissions.length === 0 || permissions.length > 100) throw new AtomError("input.invalid", "permissions: a list of 1 to 100 names");
  const named = [...new Set(permissions)];
  for (const permission of named) {
    if (typeof permission !== "string") throw new AtomError("input.invalid", "permissions: a list of names");
    if (kernel.byUrn(`permission/${permission}`)?.type !== "atom.permission") throw new AtomError("permission.unknown", permission);
  }
  let bound: Id[] | null = null;
  if (atoms !== undefined && atoms !== null) {
    if (!Array.isArray(atoms) || atoms.length === 0 || atoms.length > 100) throw new AtomError("input.invalid", "atoms: a list of 1 to 100 ids");
    bound = [...new Set(atoms)].map(id => {
      if (typeof id !== "string") throw new AtomError("input.invalid", "atoms: a list of ids");
      // W3: an atom the user may not read is not there.
      if (readable(kernel, asker, kernel.get(id)) === null) throw new AtomError("atom.not_found");
      return id;
    });
  }
  if (days !== undefined && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= TOKEN_DAYS_AT_MOST)) {
    throw new AtomError("input.invalid", `days: a whole number from 1 to ${TOKEN_DAYS_AT_MOST}`);
  }
  return { label: name, permissions: named as string[], atoms: bound, days: (days as number | undefined) ?? TOKEN_DAYS };
}

/** A30, A35: a user's sessions that are on, as when and how; the one that asks marked. */
function sessionsOf(kernel: Kernel, user: Id, current: string | undefined) {
  const { idleDays } = sessionNumbers(kernel);
  const off = kernel.get(user)?.doc.off === true;
  return everyOne(kernel, "sessions", user, SESSION)
    .filter(session => !off && endedAt(session, idleDays) === null)
    .map(session => ({
      id: session.id,
      began: session.doc.began,
      used: session.doc.used,
      ends: session.doc.ends,
      how: session.doc.how,
      this: current !== undefined && session.urn === `session/${current}`,
    }));
}

/** A30, A35: a user's ways, as that they are there. */
function waysOf(kernel: Kernel, user: Id) {
  const folder = folderOf(kernel, "sign-in", user, false);
  if (folder === null) return [];
  return kernel
    .children(folder.id, { limit: 1000 })
    .atoms.filter(way => way.doc.pending !== true)
    .map(way => {
      const kind = way.type === PASSWORD ? "password" : way.type === TOTP ? "app" : way.type === RECOVERY ? "recovery" : way.type === PASSKEY ? "passkey" : way.type;
      return {
        id: way.id,
        kind,
        at: way.doc.at ?? null,
        ...(way.type === RECOVERY ? { left: Array.isArray(way.doc.codes) ? way.doc.codes.length : 0 } : {}),
        ...(way.type === PASSKEY ? { name: way.doc.label ?? null, used: way.doc.used ?? null } : {}),
      };
    });
}

/** A user's own session or token, by its id; else null. */
function own(kernel: Kernel, urn: "sessions" | "tokens", type: string, user: Id, id: Id): Atom | null {
  const folder = folderOf(kernel, urn, user, false);
  const atom = kernel.get(id);
  return folder !== null && atom !== null && atom.parent_id === folder.id && atom.type === type ? atom : null;
}

/** Every token of a user that is on, ended; how many. */
function endTokens(kernel: Kernel, user: Id, why: string): number {
  let ended = 0;
  for (const token of everyOne(kernel, "tokens", user, TOKEN)) if (endToken(kernel, token, why)) ended++;
  return ended;
}

/** Every session of a user that is on, but `keep` (the digest of one), ended; how many. */
function endAll(kernel: Kernel, user: Id, keep: string | null, why: string): number {
  let ended = 0;
  for (const session of everyOne(kernel, "sessions", user, SESSION)) {
    if (keep !== null && session.urn === `session/${keep}`) continue;
    if (endSession(kernel, session, why)) ended++;
  }
  return ended;
}

function clearedCookie(gate: Gate): string {
  return new Bun.Cookie(gate.cookie, "", { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: 0 }).serialize();
}

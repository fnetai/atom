// Welcome links (OW1 to OW3, OW9): asked over the profile's Unix socket alone, kept in memory
// as their SHA-256 digest for ten minutes, and taken once from this machine in one transaction.

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { ALGORITHMS, madePasskey, passkeysOffered, relyingPartyOf } from "../passkeys";
import { digestOf } from "../secrets";
import { addressOf, answer, type Handler, isSocketRequest, peerAddressOf } from "../serve";
import { isLoopback } from "../settings";
import { everyOne, folderOf, iso, PASSKEY, SESSION, TOKEN } from "../store/folders";
import { cleanPasskeyLabel, defaultPasskeyLabel, keepPasskey, passkeyIdsOf } from "../store/passkeys";
import { checkPassword, hashOf, keepPassword, removePassword } from "../store/passwords";
import { LINK, linkHolds } from "../store/providers";
import { removeSecondStep } from "../store/second-step";
import { endSession, type SessionWay } from "../store/sessions";
import { tokenEndedAt } from "../store/tokens";
import { administrators, nobodyCanSignIn, userNamed } from "../store/users";
import { fromAtom, type Gate, overPlainHttp } from "./gate";
import { bytesOf, newChallenge, takeChallenge } from "./passkey";
import { signedIn } from "./session";
import { sessionLabelFromUserAgent } from "./session-label";
import { setupUser } from "./setup";

/** OW2: a welcome link is good for ten minutes. */
export const WELCOME_MINUTES = 10;
/** OW9: post-recovery removals of `stays` ways skip A27 proof for sixty seconds. */
export const RECOVERY_REMOVE_MS = 60_000;

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
// C0 controls, DEL, C1 controls, and Unicode bidirectional override/isolate controls.
const CONTROL_OR_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/;

/** OW1, OW13: true when text holds control or bidirectional formatting characters. */
export function hasControlOrBidi(text: string): boolean {
  return CONTROL_OR_BIDI_RE.test(text);
}

/** OW12: passkey display name includes the profile name when it is not `default`. */
export function displayNameFor(name: string, profileName: string | null): string {
  return profileName !== null && profileName !== "default" ? `${name} (avioos ${profileName})` : name;
}

/** A34: welcome and approval routes never accept a bearer token. */
export function rejectBearer(req: Request): void {
  if (/^bearer\s/i.test(req.headers.get("authorization") ?? "")) throw new AtomError("session.unknown");
}

/** OW3, A39, CL16: only on this machine: BOTH direct TCP/Unix peer and resolved address must be loopback, with loopback `Host`. */
export function requireLoopbackHost(req: Request): void {
  if (!isLoopback(peerAddressOf(req)) || !isLoopback(addressOf(req)) || !LOOPBACK_HOST_RE.test(req.headers.get("host") ?? "")) {
    throw new AtomError("setup.refused");
  }
}

/** OW2: making an administrator's first way ends every waiting `first` welcome link and its challenges. */
export function clearFirstWelcomes(gate: Gate): void {
  for (const [digest, link] of gate.welcomes) {
    if (link.purpose === "first") {
      gate.welcomes.delete(digest);
      clearWelcomeChallenges(gate, digest);
    }
  }
}

function clearAllWelcomes(gate: Gate): void {
  for (const digest of gate.welcomes.keys()) clearWelcomeChallenges(gate, digest);
  gate.welcomes.clear();
}

function clearWelcomeChallenges(gate: Gate, linkDigest: string): void {
  for (const [cDigest, challenge] of gate.challenges) {
    if (challenge.purpose === "welcome" && challenge.welcome === linkDigest) {
      gate.challenges.delete(cDigest);
    }
  }
}

function validateSuggestedName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new AtomError("input.invalid", "name");
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if ([...trimmed].length > 64 || hasControlOrBidi(trimmed)) throw new AtomError("input.invalid", "name");
  return trimmed;
}

function validateUserName(raw: unknown): string {
  if (typeof raw !== "string") throw new AtomError("input.invalid", "name");
  const trimmed = raw.trim();
  if (trimmed === "" || [...trimmed].length > 64 || hasControlOrBidi(trimmed)) throw new AtomError("input.invalid", "name");
  return trimmed;
}

/** OW9, A55: passkeys, linked providers, and active keys that stay after recovery. */
export async function staysAfterRecovery(kernel: KernelReader, user: Id, excludePasskeyId?: Id) {
  const tokens = (await everyOne(kernel, "tokens", user, TOKEN))
    .filter(token => typeof token.doc.app !== "string" && tokenEndedAt(token) === null)
    .map(token => ({ id: token.id, name: token.doc.label ?? null, made: token.doc.made ?? null }));
  const folder = await folderOf(kernel, "sign-in", user, false);
  const children = folder === null ? [] : (await kernel.children(folder.id, { limit: 1000 })).atoms;
  const passkeys = children
    .filter(way => way.type === PASSKEY && way.id !== excludePasskeyId && way.doc.pending !== true)
    .map(way => ({ id: way.id, name: way.doc.label ?? null, at: way.doc.at ?? null }));
  const providers: Array<{ id: Id; name: unknown; email: unknown; at: unknown }> = [];
  for (const way of children) {
    if (way.type === LINK && way.doc.pending !== true && (await linkHolds(kernel, way))) {
      providers.push({ id: way.id, name: way.doc.label ?? null, email: way.doc.email ?? null, at: way.doc.at ?? null });
    }
  }
  return { passkeys, providers, tokens };
}

async function activeAdministrators(kernel: KernelReader): Promise<Atom[]> {
  const active: Atom[] = [];
  for (const id of await administrators(kernel)) {
    const u = await kernel.get(id);
    if (u !== null && u.doc.off !== true) active.push(u);
  }
  return active;
}

/**
 * OW1, OW2: `POST /api/v1/welcome` — answered ONLY over the profile's Unix socket.
 * Mints a 128-bit single-use token (10 minutes), replacing any prior waiting link.
 */
export const createWelcome = (gate: Gate): Handler => async req => {
  // OW1: socket-only, determined strictly by the server that accepted the connection.
  if (!isSocketRequest(req)) throw new AtomError("atom.not_found");
  rejectBearer(req);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const suggested = validateSuggestedName(body.name);
  const { kernel } = gate;

  if (body.recover !== undefined && body.recover !== false) {
    const target = await kernel.reading(async tx => {
      const active = await activeAdministrators(tx);
      if (body.recover === true) {
        const rootId = (await tx.byUrn("user/root"))?.id;
        const nonRoot = rootId === undefined ? active : active.filter(a => a.id !== rootId);
        if (nonRoot.length === 1) return nonRoot[0]!;
        if (nonRoot.length > 1) throw new AtomError("input.invalid", "multiple administrators: name one");
        // No non-root active admin: allow recovering `root` only if `root` is active and not an uninitialized store.
        const rootOnly = active.find(a => a.id === rootId);
        if (rootOnly !== undefined && !(await nobodyCanSignIn(tx))) return rootOnly;
        throw new AtomError("setup.refused");
      }
      if (typeof body.recover === "string") {
        const wanted = body.recover.trim();
        if (wanted === "" || hasControlOrBidi(wanted)) throw new AtomError("input.invalid", "recover");
        const found = await userNamed(tx, wanted);
        if (found === null || found.doc.off === true || !active.some(a => a.id === found.id)) {
          throw new AtomError("setup.refused");
        }
        return found;
      }
      throw new AtomError("input.invalid", "recover");
    });
    const token = randomBytes(16).toString("base64url");
    const until = Date.now() + WELCOME_MINUTES * 60_000;
    clearAllWelcomes(gate);
    gate.welcomes.set(digestOf(token), { until, purpose: "recover", user: target.id, name: target.name });
    return answer({ token, until: iso(until), purpose: "recover", user: target.name }, 201);
  }

  if (!(await kernel.reading(tx => nobodyCanSignIn(tx)))) throw new AtomError("setup.refused");
  const token = randomBytes(16).toString("base64url");
  const until = Date.now() + WELCOME_MINUTES * 60_000;
  clearAllWelcomes(gate);
  gate.welcomes.set(digestOf(token), { until, purpose: "first", name: suggested });
  return answer({ token, until: iso(until), purpose: "first" }, 201);
};

/**
 * OW4: `POST /api/v1/welcome/check` — tells the shell whether a welcome token is still waiting,
 * before offering any way (so no passkey is made for an expired/used link).
 */
export const checkWelcome = (gate: Gate): Handler => async req => {
  fromAtom(gate, req);
  rejectBearer(req);
  requireLoopbackHost(req);
  if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  if (typeof body.token !== "string" || body.token === "") throw new AtomError("input.invalid", "token");
  const digest = digestOf(body.token);
  const link = gate.welcomes.get(digest);
  if (link === undefined || Date.now() > link.until) {
    if (link !== undefined) {
      gate.welcomes.delete(digest);
      clearWelcomeChallenges(gate, digest);
    }
    return answer({ waiting: false });
  }
  const stillValid = await gate.kernel.reading(async tx => {
    if (link.purpose === "first") return nobodyCanSignIn(tx);
    const u = link.user !== undefined ? await tx.get(link.user) : null;
    return u !== null && u.doc.off !== true && (await administrators(tx)).includes(u.id);
  });
  if (!stillValid) {
    gate.welcomes.delete(digest);
    clearWelcomeChallenges(gate, digest);
    return answer({ waiting: false });
  }
  return answer({
    waiting: true,
    purpose: link.purpose,
    name: link.name,
    until: iso(link.until),
    ways: { passkey: passkeysOffered(gate.origin), password: true },
    platform: process.platform,
    profile: gate.profileName,
  });
};

/**
 * OW3, A18, OW12: `POST /api/v1/welcome/passkey/options` — WebAuthn creation options bound to
 * a waiting welcome link (one challenge per link).
 */
export const welcomePasskeyOptions = (gate: Gate): Handler => async req => {
  fromAtom(gate, req);
  rejectBearer(req);
  requireLoopbackHost(req);
  if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  if (typeof body.token !== "string" || body.token === "") throw new AtomError("input.invalid", "token");
  const digest = digestOf(body.token);
  const link = gate.welcomes.get(digest);
  if (link === undefined || Date.now() > link.until) {
    if (link !== undefined) {
      gate.welcomes.delete(digest);
      clearWelcomeChallenges(gate, digest);
    }
    throw new AtomError("sign_in.refused");
  }
  if (!passkeysOffered(gate.origin)) throw new AtomError("sign_in.way_off");

  const name = link.purpose === "recover" ? link.name! : validateUserName(body.name ?? link.name ?? "");
  let userHandle: string;
  let existing: string[] = [];
  if (link.purpose === "recover") {
    const found = await gate.kernel.reading(async tx => {
      const u = await tx.get(link.user!);
      if (u === null || u.doc.off === true || !(await administrators(tx)).includes(u.id)) {
        throw new AtomError("sign_in.refused");
      }
      return { id: u.id, existing: await passkeyIdsOf(tx, u.id) };
    });
    userHandle = Buffer.from(found.id).toString("base64url");
    existing = found.existing;
  } else {
    const there = await gate.kernel.reading(tx => userNamed(tx, name));
    userHandle = there !== null ? Buffer.from(there.id).toString("base64url") : randomBytes(16).toString("base64url");
  }

  // OW3, A18: strictly one waiting challenge per welcome link.
  clearWelcomeChallenges(gate, digest);
  const challenge = await newChallenge(gate, { purpose: "welcome", until: 0, welcome: digest, userHandle });
  return answer({
    challenge,
    rp: { id: relyingPartyOf(gate.origin), name: "avioos" },
    user: { id: userHandle, name, displayName: displayNameFor(name, gate.profileName) },
    pubKeyCredParams: ALGORITHMS.map(alg => ({ type: "public-key", alg })),
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none",
    timeout: 5 * 60_000,
    excludeCredentials: existing.map(id => ({ type: "public-key", id })),
  });
};

/**
 * OW3, OW9: `POST /api/v1/welcome/take` — takes a waiting welcome link on this machine only,
 * in one transaction, recording the chosen way and answering a session.
 */
export const takeWelcome = (gate: Gate): Handler => async req => {
  fromAtom(gate, req);
  rejectBearer(req);
  requireLoopbackHost(req);
  if (overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  if (typeof body.token !== "string" || body.token === "") throw new AtomError("input.invalid", "token");

  // OW3: unknown/expired/taken link is `401 sign_in.refused` BEFORE any other work, uncounted.
  const digest = digestOf(body.token);
  const link = gate.welcomes.get(digest);
  if (link === undefined || Date.now() > link.until) {
    if (link !== undefined) {
      gate.welcomes.delete(digest);
      clearWelcomeChallenges(gate, digest);
    }
    throw new AtomError("sign_in.refused");
  }

  const way = body.way;
  if (typeof way !== "object" || way === null || Array.isArray(way)) throw new AtomError("input.invalid", "way");
  const wayObj = way as JsonObject;
  const kind = wayObj.kind;
  if (kind !== "password" && kind !== "passkey") throw new AtomError("input.invalid", "way.kind");

  const firstName = link.purpose === "first" ? validateUserName(body.name) : null;

  let passwordHash: string | null = null;
  let passkeyMade: Awaited<ReturnType<typeof madePasskey>> | null = null;
  let passkeyLabel: string | undefined;
  let passkeyDefaultLabel = "Passkey";
  let passkeyHandle: string | undefined;

  if (kind === "password") {
    const password = checkPassword(wayObj.password);
    passwordHash = await hashOf(gate.key, password);
  } else {
    if (!passkeysOffered(gate.origin)) throw new AtomError("sign_in.way_off");
    if (wayObj.name !== undefined) passkeyLabel = cleanPasskeyLabel(wayObj.name);
    passkeyDefaultLabel = defaultPasskeyLabel(req.headers.get("user-agent"), wayObj.authenticatorAttachment);
    const response = (wayObj.response ?? {}) as Record<string, unknown>;
    const clientDataJSON = bytesOf(response.clientDataJSON);
    const entry = await takeChallenge(gate, clientDataJSON);
    if (entry.purpose !== "welcome" || entry.welcome !== digest) throw new AtomError("sign_in.refused");
    passkeyHandle = entry.userHandle;
    passkeyMade = await madePasskey({ clientDataJSON, attestationObject: bytesOf(response.attestationObject) }, gate.origin);
  }

  let sessionWay: SessionWay = {};
  let recoverExtras: { stays?: Awaited<ReturnType<typeof staysAfterRecovery>>; way_enabled?: boolean } = {};
  let recoverStaysIds: Id[] = [];
  let initialOwnerId: Id | null = null;

  const status = link.purpose === "first" ? 201 : 200;
  return signedIn(
    gate,
    null,
    link.purpose === "first" ? "welcome" : "recover",
    status,
    async tx => {
      // OW3: re-check digest, expiry, and OW1's condition inside one transaction.
      if (gate.welcomes.get(digest) !== link || Date.now() > link.until) throw new AtomError("sign_in.refused");

      if (link.purpose === "first") {
        if (!(await nobodyCanSignIn(tx))) throw new AtomError("setup.refused");
        const userId = await setupUser(tx, firstName!);
        initialOwnerId = userId;
        if (kind === "password") {
          const at = await keepPassword(tx, userId, passwordHash!);
          sessionWay = { way_id: "password", way_at: at };
        } else {
          const pk = await keepPasskey(tx, userId, { ...passkeyMade!, label: passkeyLabel, defaultLabel: passkeyDefaultLabel, handle: passkeyHandle });
          sessionWay = { way_id: pk.id, way_at: String(pk.doc.at) };
        }
        return userId;
      }

      // OW9: recovery for an active administrator.
      const userId = link.user!;
      const target = await tx.get(userId);
      if (target === null || target.doc.off === true || !(await administrators(tx)).includes(userId)) {
        throw new AtomError("setup.refused");
      }
      await removeSecondStep(tx, userId);
      for (const session of await everyOne(tx, "sessions", userId, SESSION)) await endSession(tx, session, "let back in");

      let wayId: string;
      let wayAt: string;
      if (kind === "password") {
        wayAt = await keepPassword(tx, userId, passwordHash!);
        wayId = "password";
      } else {
        await removePassword(tx, userId);
        const pk = await keepPasskey(tx, userId, { ...passkeyMade!, label: passkeyLabel, defaultLabel: passkeyDefaultLabel, handle: passkeyHandle });
        wayId = pk.id;
        wayAt = String(pk.doc.at);
      }

      // OW9, A44: if the chosen way was turned off in settings/sign-in, turn it on and record it.
      let wayEnabled = false;
      const signInSettings = await tx.byUrn("settings/sign-in");
      if (signInSettings !== null) {
        const ways = ((signInSettings.doc.ways ?? {}) as JsonObject);
        if (ways[kind] !== true) {
          await tx.update(signInSettings.id, { doc: { ...signInSettings.doc, ways: { ...ways, [kind]: true } } });
          wayEnabled = true;
        }
      }

      const stays = await staysAfterRecovery(tx, userId, kind === "passkey" ? wayId : undefined);
      recoverExtras = { stays, ...(wayEnabled ? { way_enabled: true } : {}) };
      recoverStaysIds = [...stays.passkeys.map(p => p.id), ...stays.providers.map(p => p.id)];

      // OW9: write durable `atom.recovery` mark under `system/recoveries`.
      const recoveriesFolder = await tx.byUrn("recoveries");
      if (recoveriesFolder === null) throw new AtomError("store.failed", "the store has no recoveries");
      const nowIso = iso(Date.now());
      const recAtom = await tx.create({
        parent_id: recoveriesFolder.id,
        doc: {
          name: `recovery-${Date.now()}-${randomBytes(4).toString("hex")}`,
          type: "atom.recovery",
          user: userId,
          user_name: target.name,
          at: nowIso,
          by: "machine",
          way: kind,
          way_id: wayId,
          way_at: wayAt,
          way_enabled: wayEnabled,
          pre_existing_ways: recoverStaysIds,
          dismissed_by_ways: [],
          dismissed_by_admins: [],
          seen_by_recovery_way: false,
          revoked: false,
        },
      });
      sessionWay = { way_id: wayId, way_at: wayAt, recovery_id: recAtom.id };
      return userId;
    },
    () => {
      // Link consumed once the transaction holds.
      gate.welcomes.delete(digest);
      clearWelcomeChallenges(gate, digest);
      if (link.purpose === "first") {
        clearFirstWelcomes(gate);
        if (gate.setup !== null && gate.setup.for === undefined) {
          const file = gate.setup.file;
          gate.setup = null;
          if (file !== null) rmSync(file, { force: true });
        }
        if (gate.ephemeral !== null) {
          void gate.ephemeral.delete("setup", digestOf("cluster-setup")).catch(() => {});
        }
        if (initialOwnerId !== null) gate.onOwnerSetup?.(initialOwnerId);
      }
    },
    undefined,
    async (who, sessionDigest) => {
      if (link.purpose === "recover") {
        // Prune expired recovery sessions before recording this one.
        const now = Date.now();
        const until = now + RECOVERY_REMOVE_MS;
        if (gate.ephemeral !== null) {
          await gate.ephemeral.put(
            "recovery_session",
            sessionDigest,
            { user: who, until, staysWays: recoverStaysIds },
            until,
            10_000,
            now,
          );
        } else {
          for (const [k, v] of gate.recoverySessions) if (now > v.until) gate.recoverySessions.delete(k);
          gate.recoverySessions.set(sessionDigest, {
            user: who,
            until,
            staysWays: new Set(recoverStaysIds),
          });
        }
        return recoverExtras;
      }
      return {};
    },
    () => sessionWay,
    sessionLabelFromUserAgent(req.headers.get("user-agent")),
  );
};

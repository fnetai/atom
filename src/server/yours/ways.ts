// One's ways to sign in (A30): seen; an authenticator app and recovery codes (A21, A22),
// passkeys (A18 to A20) and providers (A24) added with proof; an app, a passkey or a provider removed with proof.

import { type Atom, AtomError, type Id } from "../../../contract/model";
import type { KernelReader, KernelWriter } from "../../kernel/kernel";
import { writingAs } from "../asker";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { ALGORITHMS, madePasskey, passkeysOffered, relyingPartyOf } from "../passkeys";
import { answer, type Handler } from "../serve";
import { type Challenge, cookieOf, fromAtom, type Gate, overPlainHttp, passkeyCookieOf } from "../signin/gate";
import { bytesOf, newChallenge, passkeysOn, takeChallenge } from "../signin/passkey";
import { leave, providersOn } from "../signin/provider";
import { displayNameFor } from "../signin/welcome";
import { base32, newTotpSecret, totpStep } from "../steps";
import { folderOf, PASSKEY, PASSWORD, RECOVERY, TOTP } from "../store/folders";
import { cleanPasskeyLabel, defaultPasskeyLabel, keepPasskey, passkeyIdsOf } from "../store/passkeys";
import { LINK, linkHolds, providerOf } from "../store/providers";
import { confirmApp, keepPendingApp, newRecovery, pendingApp, removeSecondStep, secondStepOf } from "../store/second-step";

import { keepsAWay, waysOn } from "./kept";
import { PREFS } from "./prefs";
import { countTry, proven } from "./proof";
import { withSession } from "./shared";

/** A30, A35: a user's ways, as that they are there. */
export async function waysOf(kernel: KernelReader, user: Id) {
  const folder = await folderOf(kernel, "sign-in", user, false);
  if (folder === null) return [];
  return (await kernel.children(folder.id, { limit: 1000 }))
    // The user's apps (SH15) and preferences (FL2) lie beside the ways, and are none.
    .atoms.filter(way => way.doc.pending !== true && !(way.name === "apps" && way.type === "atom.folder") && !(way.name === "prefs" && way.type === PREFS))
    .map(way => {
      const kind = way.type === PASSWORD ? "password" : way.type === TOTP ? "app" : way.type === RECOVERY ? "recovery" : way.type === PASSKEY ? "passkey" : way.type === LINK ? "provider" : way.type;
      return {
        id: way.id,
        kind,
        at: way.doc.at ?? null,
        ...(way.type === RECOVERY ? { left: Array.isArray(way.doc.codes) ? way.doc.codes.length : 0 } : {}),
        ...(way.type === PASSKEY ? { name: way.doc.label ?? null, used: way.doc.used ?? null } : {}),
        ...(way.type === LINK ? { name: way.doc.label ?? null, email: way.doc.email ?? null } : {}),
      };
    });
}

/** A21, A18, A24: a way of a user that removing a way removes, by its id: its app, one of its passkeys or providers; else not there, or not removed this way. */
export async function appOf(kernel: KernelReader, user: Id, id: Id): Promise<Atom> {
  const folder = await folderOf(kernel, "sign-in", user, false);
  const way = await kernel.get(id);
  if (folder === null || way === null || way.parent_id !== folder.id || way.doc.pending === true) throw new AtomError("atom.not_found");
  if (way.type !== TOTP && way.type !== PASSKEY && way.type !== LINK) throw new AtomError("input.invalid", "only an app, a passkey or a provider is removed this way: a password is set again, and recovery codes are asked for anew");
  return way;
}

/** Whether the way was there: an app goes with its recovery codes (A21), a passkey (A18) or a provider (A24) alone. */
export async function removeWay(kernel: KernelWriter, user: Id, id: Id): Promise<boolean> {
  const way = await kernel.get(id);
  if (way === null) return false;
  if (way.type === PASSKEY || way.type === LINK) {
    await appOf(kernel, user, id);
    await kernel.remove(id);
    return true;
  }
  return removeSecondStep(kernel, user);
}

/** A30, A35: one's ways in one pass, with `this: true` on the way this session began with, `active`, and per-way `removable`. */
export const listWays = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, false);
  return kernel.reading(async tx => {
    const folder = await folderOf(tx, "sign-in", asker.user, false);
    const atoms =
      folder === null
        ? []
        : (await tx.children(folder.id, { limit: 1000 })).atoms.filter(
            way =>
              way.doc.pending !== true &&
              !(way.name === "apps" && way.type === "atom.folder") &&
              !(way.name === "prefs" && way.type === PREFS),
          );
    const enabled = await waysOn(tx);
    const offered = passkeysOffered(gate.origin);
    const sessionAtom = asker.session !== undefined ? await tx.byUrn(`session/${asker.session}`) : null;
    const currentWayId = typeof sessionAtom?.doc.way_id === "string" ? sessionAtom.doc.way_id : null;

    let hasPw = false;
    let passkeyCount = 0;
    const activeLinks = new Set<Id>();
    for (const way of atoms) {
      if (way.type === PASSWORD) hasPw = true;
      else if (way.type === PASSKEY) passkeyCount++;
      else if (way.type === LINK && enabled.provider && (await linkHolds(tx, way))) activeLinks.add(way.id);
    }
    const activeTotal = (enabled.password && hasPw ? 1 : 0) + (enabled.passkey && offered ? passkeyCount : 0) + activeLinks.size;

    const ways = atoms.map(way => {
      const kind =
        way.type === PASSWORD
          ? "password"
          : way.type === TOTP
            ? "app"
            : way.type === RECOVERY
              ? "recovery"
              : way.type === PASSKEY
                ? "passkey"
                : way.type === LINK
                  ? "provider"
                  : way.type;
      const isThis = currentWayId !== null && (kind === "password" ? currentWayId === "password" : currentWayId === way.id);
      const active =
        kind === "password"
          ? enabled.password
          : kind === "passkey"
            ? enabled.passkey && offered
            : kind === "provider"
              ? activeLinks.has(way.id)
              : false;
      const removable =
        kind === "app" ? true : kind === "recovery" ? false : activeTotal === 0 || (active ? activeTotal > 1 : true);
      return {
        id: way.id,
        kind,
        at: way.doc.at ?? null,
        ...(way.type === RECOVERY ? { left: Array.isArray(way.doc.codes) ? way.doc.codes.length : 0 } : {}),
        ...(way.type === PASSKEY ? { name: way.doc.label ?? null, used: way.doc.used ?? null } : {}),
        ...(way.type === LINK ? { name: way.doc.label ?? null, email: way.doc.email ?? null } : {}),
        ...(isThis ? { this: true } : {}),
        ...(kind === "password" || kind === "passkey" || kind === "provider" ? { active } : {}),
        removable,
      };
    });
    return answer({
      ways,
      can_add_passkey: enabled.passkey && offered && !overPlainHttp(gate, req),
      can_set_password: enabled.password,
    });
  });
};

/** A21, A27, A44: an authenticator app, added with proof, to be confirmed by a code of it. */
export const addApp = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  // A44: the second step that is off is not added; one a user has is still asked.
  const ways = (await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc.ways)) as { totp?: unknown } | undefined;
  if (ways?.totp !== true) throw new AtomError("sign_in.way_off");
  await proven(gate, req, asker.user, body);
  const secret = newTotpSecret();
  await writingAs(kernel, asker, tx => keepPendingApp(tx, gate.key, asker.user, secret));
  const name = await kernel.reading(async tx => (await tx.get(asker.user))!.name);
  const issuer = `Atom ${new URL(gate.origin).host}`;
  const uri = `otpauth://totp/${encodeURIComponent(`${issuer}:${name}`)}?secret=${base32(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  return answer({ secret: base32(secret), uri }, 201);
};

/** A21, A22: the app being added confirmed by a code of it; ten recovery codes, shown once. */
export const confirmOwnApp = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const code = typeof body.code === "string" ? body.code.trim() : "";
  // A44: nor confirmed once the second step is off.
  const ways = (await kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc.ways)) as { totp?: unknown } | undefined;
  if (ways?.totp !== true) throw new AtomError("sign_in.way_off");
  const counted = await countTry(gate, req, asker.user);
  const codes = await writingAs(kernel, asker, async tx => {
    const secret = await pendingApp(tx, gate.key, asker.user);
    if (secret === null) throw new AtomError("atom.not_found");
    const step = totpStep(secret, code, 0);
    if (step === null) throw new AtomError("sign_in.refused");
    return confirmApp(tx, gate.key, asker.user, secret, step);
  });
  counted();
  return answer({ recovery: codes });
};

/** A22, A27: ten new recovery codes, with proof, in place of the old. */
export const renewRecovery = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  if ((await kernel.reading(tx => secondStepOf(tx, asker.user))) === null) throw new AtomError("atom.not_found");
  await proven(gate, req, asker.user, body);
  return answer({ recovery: await writingAs(kernel, asker, tx => newRecovery(tx, asker.user)) });
};

/** A21, A18, A27, OW9, OW14: one's app, passkey, provider, or password (when another way stays) removed with proof — or within 60 s of a recovery take for ways in `stays`. */
export const removeOwnWay = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const ownRemovable = async (tx: KernelReader): Promise<Atom> => {
    const folder = await folderOf(tx, "sign-in", asker.user, false);
    const way = await tx.get(id!);
    if (folder === null || way === null || way.parent_id !== folder.id || way.doc.pending === true) throw new AtomError("atom.not_found");
    if (way.type !== TOTP && way.type !== PASSKEY && way.type !== LINK && way.type !== PASSWORD) {
      throw new AtomError("input.invalid", "only a password, an app, a passkey or a provider is removed this way");
    }
    return way;
  };
  // A38, A44: not the last way of one's own that signs in alone: asked before the proof, so that a refused removal takes no code, and again as it removes.
  const keeps = async (tx: KernelReader) => keepsAWay(gate, asker.user, await waysOn(tx), { way: id! }, false, tx);
  await kernel.reading(async tx => {
    await ownRemovable(tx);
    await keeps(tx);
  });
  // OW9: 60-second no-proof exemption strictly for ways in `stays` of THIS recovery session.
  let exempt = false;
  let localRec: ReturnType<Gate["recoverySessions"]["get"]>;
  if (body.recovery === true && asker.session !== undefined) {
    if (gate.ephemeral !== null) {
      const opened = await gate.ephemeral.get<{ user: Id; until: number; staysWays: Id[] }>("recovery_session", asker.session);
      exempt =
        opened !== null &&
        opened.data.user === asker.user &&
        Date.now() <= opened.data.until &&
        opened.data.staysWays.includes(id!);
    } else {
      localRec = gate.recoverySessions.get(asker.session);
      exempt = localRec !== undefined && localRec.user === asker.user && Date.now() <= localRec.until && localRec.staysWays.has(id!);
    }
  }
  if (!exempt) await proven(gate, req, asker.user, body);
  const removed = await writingAs(kernel, asker, async tx => {
    const way = await ownRemovable(tx);
    await keeps(tx);
    if (way.type === PASSWORD) {
      await tx.remove(way.id);
      return true;
    }
    return removeWay(tx, asker.user, id!);
  });
  if (exempt && removed) {
    if (gate.ephemeral !== null && asker.session !== undefined) {
      await gate.ephemeral.mutate<{ user: Id; until: number; staysWays: Id[] }, void>("recovery_session", asker.session, Date.now(), current => {
        if (current === null) return { action: "keep", result: undefined };
        const nextWays = current.data.staysWays.filter(w => w !== id!);
        if (nextWays.length === 0) return { action: "delete", result: undefined };
        return { action: "set", data: { ...current.data, staysWays: nextWays }, expiresAt: current.expiresAt, result: undefined };
      });
    } else {
      localRec?.staysWays.delete(id!);
    }
  }
  return answer({ removed });
};

/** A18 to A20, A27, OW12: the options of a passkey to add, with proof, validating any explicit name before proof. */
export const passkeyOptions = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await passkeysOn(gate, req);
  if (body.name !== undefined) cleanPasskeyLabel(body.name);
  await proven(gate, req, asker.user, body);
  const challenge = await newChallenge(gate, { purpose: "add", until: 0, user: asker.user, session: asker.session });
  const { name, existing } = await kernel.reading(async tx => ({ name: (await tx.get(asker.user))!.name, existing: await passkeyIdsOf(tx, asker.user) }));
  return answer({
    challenge,
    rp: { id: relyingPartyOf(gate.origin), name: "avioos" },
    user: { id: Buffer.from(asker.user).toString("base64url"), name, displayName: displayNameFor(name, gate.profileName) },
    pubKeyCredParams: ALGORITHMS.map(alg => ({ type: "public-key", alg })),
    // A18: only passkeys the device finds by itself; A19: the user verified by it.
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none",
    timeout: 5 * 60_000,
    excludeCredentials: existing.map(id => ({ type: "public-key", id })),
  });
};

/** A18, A19: the device's answer to that challenge: a passkey kept with explicit or numbered default label. */
export const addPasskey = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await passkeysOn(gate, req);
  const label = body.name === undefined ? undefined : cleanPasskeyLabel(body.name);
  const defaultLabel = defaultPasskeyLabel(req.headers.get("user-agent"), body.authenticatorAttachment);
  const response = (body.response ?? {}) as Record<string, unknown>;
  const clientDataJSON = bytesOf(response.clientDataJSON);
  const entry = await takeChallenge(gate, clientDataJSON);
  if (entry.purpose !== "add" || entry.user !== asker.user || entry.session !== asker.session) throw new AtomError("sign_in.refused");
  const made = await madePasskey({ clientDataJSON, attestationObject: bytesOf(response.attestationObject) }, gate.origin);
  const kept = await writingAs(kernel, asker, async tx => {
    if (!(await waysOn(tx)).passkey) throw new AtomError("sign_in.way_off");
    return keepPasskey(tx, asker.user, { ...made, label, defaultLabel });
  });
  return answer({ id: kept.id, kind: "passkey", name: String(kept.doc.label) }, 201);
};

/** A18, A27, A30: rename one's own passkey with proof, re-reading inside the write transaction. */
export const renameOwnWay = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const ownPasskey = async (tx: KernelReader): Promise<Atom> => {
    const folder = await folderOf(tx, "sign-in", asker.user, false);
    const way = await tx.get(id!);
    if (
      folder === null ||
      way === null ||
      way.parent_id !== folder.id ||
      way.doc.pending === true ||
      (way.name === "apps" && way.type === "atom.folder") ||
      (way.name === "prefs" && way.type === PREFS)
    ) {
      throw new AtomError("atom.not_found");
    }
    if (way.type !== PASSKEY) throw new AtomError("input.invalid", "only a passkey can be renamed");
    return way;
  };
  const label = cleanPasskeyLabel(body.name);
  await kernel.reading(async tx => {
    await ownPasskey(tx);
  });
  await proven(gate, req, asker.user, body);
  await writingAs(kernel, asker, async tx => {
    const fresh = await ownPasskey(tx);
    await tx.update(fresh.id, { doc: { ...fresh.doc, label } });
  });
  return answer({ id: id!, kind: "passkey", name: label });
};


/**
 * A24, A27: a provider linked to one's own user, from a session, with proof: off to the
 * provider, as signing in with it goes (A23), for this user and this session; where to go is
 * answered, for the browser to go there.
 */
export const linkProvider = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  await providersOn(gate, req);
  const provider = await kernel.reading(tx => providerOf(tx, id!));
  if (provider === null) throw new AtomError("atom.not_found");
  await proven(gate, req, asker.user, body);
  const { location, cookie } = await leave(gate, req, provider, { link: { user: asker.user, session: asker.session! } });
  return answer({ location }, 200, { "Set-Cookie": cookie });
};

// Recovery marks (OW9): durable `atom.recovery` atoms under `system/recoveries`, read by
// administrators, dismissed per-way or per-administrator (only by a pre-existing way until
// 30 days have passed), and revocable ("This wasn't me") for everyone.

import { type Atom, AtomError, type Id, type JsonObject } from "../../../contract/model";
import type { KernelReader } from "../../kernel/kernel";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { addressOf, answer, type Handler, isSocketRequest } from "../serve";
import { isLoopback } from "../settings";
import type { Gate } from "../signin/gate";
import { DAY, everyOne, folderOf, PASSKEY, SESSION } from "../store/folders";
import { passwordAtomOf, removePassword } from "../store/passwords";
import { endSession } from "../store/sessions";
import { type AskedOf, isAdministrator } from "../store/users";
import { withSession } from "./shared";
import { stillStands } from "../store/standing";

const THIRTY_DAYS_MS = 30 * DAY;

function isSessionFromRecoveryWay(session: Atom, rec: Atom): boolean {
  if (session.doc.recovery_id === rec.id) return true;
  const recWayId = typeof rec.doc.way_id === "string" ? rec.doc.way_id : null;
  const recWayAt = typeof rec.doc.way_at === "string" ? rec.doc.way_at : null;
  if (recWayId === null) return false;
  if (session.doc.way_id !== recWayId) return false;
  if (recWayId === "password" && recWayAt !== null) return session.doc.way_at === recWayAt;
  return true;
}

function sessionWayKey(session: Atom): string {
  const wayId = typeof session.doc.way_id === "string" ? session.doc.way_id : String(session.doc.how ?? "unknown");
  if (wayId === "password" && typeof session.doc.way_at === "string") return `password:${session.doc.way_at}`;
  return wayId;
}

function isPreExistingWay(session: Atom, rec: Atom): boolean {
  if (isSessionFromRecoveryWay(session, rec)) return false;
  if (Array.isArray(rec.doc.pre_existing_ways)) {
    const wayId = typeof session.doc.way_id === "string" ? session.doc.way_id : null;
    return wayId !== null && stringList(rec.doc.pre_existing_ways).includes(wayId);
  }
  const recAt = Date.parse(String(rec.doc.at ?? ""));
  if (Number.isNaN(recAt)) return false;
  const wayAt = typeof session.doc.way_at === "string" ? Date.parse(session.doc.way_at) : NaN;
  if (!Number.isNaN(wayAt)) return wayAt < recAt;
  // Legacy session without `way_at`: fall back to session `began` strictly before recovery.
  const began = Date.parse(String(session.doc.began ?? ""));
  return !Number.isNaN(began) && began < recAt;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

async function listRecoveryAtoms(kernel: KernelReader): Promise<Atom[]> {
  const folder = await kernel.byUrn("recoveries");
  if (folder === null) return [];
  const found: Atom[] = [];
  let after: string | undefined;
  do {
    const page = await kernel.children(folder.id, { limit: 1000, after });
    for (const atom of page.atoms) if (atom.type === "atom.recovery") found.push(atom);
    after = page.next ?? undefined;
  } while (after !== undefined);
  // Newest first.
  found.sort((a, b) => String(b.doc.at ?? "").localeCompare(String(a.doc.at ?? "")));
  return found;
}

async function findRecoveryAtom(kernel: KernelReader, id: Id): Promise<Atom | null> {
  const folder = await kernel.byUrn("recoveries");
  if (folder === null) return null;
  const atom = await kernel.get(id);
  if (atom === null || atom.type !== "atom.recovery" || atom.parent_id !== folder.id) return null;
  return atom;
}

/** OW9: fast read-only check used by `GET /api/v1/me` so Home stays within 4 requests when no recovery mark is pending (AS11). */
export async function hasPendingRecoveries(kernel: KernelReader, asker: AskedOf, sessionDigest: string): Promise<boolean> {
  if (!(await isAdministrator(kernel, asker))) return false;
  const user = asker.user;
  const session = await kernel.byUrn(`session/${sessionDigest}`);
  if (session === null) return false;
  const wayKey = sessionWayKey(session);
  for (const rec of await listRecoveryAtoms(kernel)) {
    if (rec.doc.revoked === true) continue;
    const recUserId = String(rec.doc.user ?? "");
    if (recUserId === user) {
      if (stringList(rec.doc.dismissed_by_ways).includes(wayKey)) continue;
      if (isSessionFromRecoveryWay(session, rec) && rec.doc.seen_by_recovery_way === true) continue;
      return true;
    } else {
      if (stringList(rec.doc.dismissed_by_admins).includes(user)) continue;
      return true;
    }
  }
  return false;
}

/**
 * OW9: `GET /api/v1/me/recoveries` — active recovery marks visible to this session.
 * Non-administrators receive `{ recoveries: [] }`.
 */
export const listRecoveries = (gate: Gate): Handler => async req => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, false);
  const passive = req.headers.get("x-atom-passive") === "1";

  const { items, markSeen } = await kernel.reading(async tx => {
    if (!(await isAdministrator(tx, asker))) return { items: [], markSeen: [] as Atom[] };
    const session = await tx.byUrn(`session/${asker.session}`);
    if (session === null) return { items: [], markSeen: [] as Atom[] };
    const now = Date.now();
    const wayKey = sessionWayKey(session);
    const items: Array<{
      id: Id;
      user: { id: Id; name: string };
      at: string;
      by: string;
      way: string;
      way_id?: string;
      way_enabled?: boolean;
      can_dismiss: boolean;
      can_revoke: boolean;
    }> = [];
    const markSeen: Atom[] = [];

    for (const rec of await listRecoveryAtoms(tx)) {
      if (rec.doc.revoked === true) continue;
      const recUserId = String(rec.doc.user ?? "");
      const recUserName = String(rec.doc.user_name ?? (await tx.get(recUserId))?.name ?? "");
      const recAt = String(rec.doc.at ?? "");
      const recAtMs = Date.parse(recAt);
      const past30Days = !Number.isNaN(recAtMs) && now - recAtMs >= THIRTY_DAYS_MS;

      if (recUserId === asker.user) {
        const fromRecoveryWay = isSessionFromRecoveryWay(session, rec);
        const dismissedWays = stringList(rec.doc.dismissed_by_ways);
        if (dismissedWays.includes(wayKey)) continue;
        if (fromRecoveryWay) {
          // Shown once to a session begun by the way recovery made.
          if (rec.doc.seen_by_recovery_way === true) continue;
          if (!passive) markSeen.push(rec);
        }
        const preExisting = isPreExistingWay(session, rec);
        const canDismiss = preExisting || past30Days;
        const canRevoke = preExisting;
        items.push({
          id: rec.id,
          user: { id: recUserId, name: recUserName },
          at: recAt,
          by: String(rec.doc.by ?? "machine"),
          way: String(rec.doc.way ?? ""),
          ...(typeof rec.doc.way_id === "string" ? { way_id: rec.doc.way_id } : {}),
          ...(rec.doc.way_enabled === true ? { way_enabled: true } : {}),
          can_dismiss: canDismiss,
          can_revoke: canRevoke,
        });
      } else {
        const dismissedAdmins = stringList(rec.doc.dismissed_by_admins);
        if (dismissedAdmins.includes(asker.user)) continue;
        items.push({
          id: rec.id,
          user: { id: recUserId, name: recUserName },
          at: recAt,
          by: String(rec.doc.by ?? "machine"),
          way: String(rec.doc.way ?? ""),
          ...(typeof rec.doc.way_id === "string" ? { way_id: rec.doc.way_id } : {}),
          ...(rec.doc.way_enabled === true ? { way_enabled: true } : {}),
          can_dismiss: true,
          can_revoke: false,
        });
      }
    }
    return { items, markSeen };
  });

  if (markSeen.length > 0) {
    await kernel.transaction(async tx => {
      for (const rec of markSeen) {
        const fresh = await tx.get(rec.id);
        if (fresh !== null && fresh.doc.seen_by_recovery_way !== true) {
          await tx.update(fresh.id, { doc: { ...fresh.doc, seen_by_recovery_way: true } });
        }
      }
    });
  }

  const local = isSocketRequest(req) || isLoopback(addressOf(req));
  return answer({ recoveries: items, platform: process.platform, local });
};

/**
 * OW9: `POST /api/v1/me/recoveries/:id/dismiss` — hides a recovery Banner for this way (for the
 * recovered user) or for this administrator (for another admin). Refuses dismissal by the
 * recovery-made way (or any post-recovery way) before 30 days (`403 permission.denied`).
 */
export const dismissRecovery = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");

  await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    if (!(await isAdministrator(tx, asker))) throw new AtomError("atom.not_found");
    const rec = await findRecoveryAtom(tx, id!);
    if (rec === null) throw new AtomError("atom.not_found");
    const session = await tx.byUrn(`session/${asker.session}`);
    if (session === null) throw new AtomError("session.unknown");

    const recUserId = String(rec.doc.user ?? "");
    if (recUserId === asker.user) {
      const recAtMs = Date.parse(String(rec.doc.at ?? ""));
      const past30Days = !Number.isNaN(recAtMs) && Date.now() - recAtMs >= THIRTY_DAYS_MS;
      if (!isPreExistingWay(session, rec) && !past30Days) {
        throw new AtomError("permission.denied", "recovery.dismiss");
      }
      const key = sessionWayKey(session);
      const list = stringList(rec.doc.dismissed_by_ways);
      if (!list.includes(key)) {
        await tx.update(rec.id, { doc: { ...rec.doc, dismissed_by_ways: [...list, key] } });
      }
    } else {
      const list = stringList(rec.doc.dismissed_by_admins);
      if (!list.includes(asker.user)) {
        await tx.update(rec.id, { doc: { ...rec.doc, dismissed_by_admins: [...list, asker.user] } });
      }
    }
  });

  return answer({ dismissed: true });
};

/**
 * OW9: `POST /api/v1/me/recoveries/:id/revoke` ("This wasn't me") — removes the way that recovery
 * made, ends all sessions begun by it, and resolves the recovery mark for everyone.
 */
export const revokeRecovery = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");

  const sessionsEnded = await kernel.transaction(async tx => {
    await stillStands(tx, asker);
    if (!(await isAdministrator(tx, asker))) throw new AtomError("atom.not_found");
    const rec = await findRecoveryAtom(tx, id!);
    if (rec === null) throw new AtomError("atom.not_found");
    const session = await tx.byUrn(`session/${asker.session}`);
    if (session === null) throw new AtomError("session.unknown");

    const recUserId = String(rec.doc.user ?? "");
    if (recUserId !== asker.user || !isPreExistingWay(session, rec)) {
      throw new AtomError("permission.denied", "recovery.revoke");
    }

    // Remove the way created by that recovery.
    const recWay = String(rec.doc.way ?? "");
    const recWayId = typeof rec.doc.way_id === "string" ? rec.doc.way_id : null;
    const recWayAt = typeof rec.doc.way_at === "string" ? rec.doc.way_at : null;
    if (recWay === "passkey" && recWayId !== null) {
      const folder = await folderOf(tx, "sign-in", asker.user, false);
      const pk = await tx.get(recWayId);
      if (folder !== null && pk !== null && pk.parent_id === folder.id && pk.type === PASSKEY) {
        await tx.remove(pk.id);
      }
    } else if (recWay === "password") {
      const pw = await passwordAtomOf(tx, asker.user);
      if (pw !== null && (recWayAt === null || pw.doc.at === recWayAt)) {
        await removePassword(tx, asker.user);
      }
    }

    // End all sessions begun by the recovery-made way (never ending caller's own session).
    let ended = 0;
    for (const s of await everyOne(tx, "sessions", asker.user, SESSION)) {
      if (s.id === session.id) continue;
      if (isSessionFromRecoveryWay(s, rec) && (await endSession(tx, s, "revoked recovery"))) {
        ended++;
      }
    }

    // Mark resolved for everyone.
    await tx.update(rec.id, { doc: { ...(rec.doc as JsonObject), revoked: true } });
    return ended;
  });

  return answer({ revoked: true, sessions_ended: sessionsEnded });
};

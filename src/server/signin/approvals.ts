// Program approvals (OW13, OW14): the CLI and agents ask for a key (or to list/revoke keys),
// the owner approves in the browser with an 8-character code and A27 proof, and only the asking
// program — holding a 128-bit secret — collects the result once.

import { randomBytes, randomInt } from "node:crypto";
import { AtomError, type Id, type JsonObject } from "../../../contract/model";
import { makeAgent } from "../agents/agents";
import { descriptionOf, nameOf, newAgentSpec, permissionsOf as agentPermissionsOf } from "../agents/spec";
import { writingAs } from "../asker";
import { readable } from "../atoms";
import { bodyOf, OTHER_BODY_LIMIT } from "../changes";
import { digestOf, same } from "../secrets";
import { addressOf, answer, type Handler, isSocketRequest } from "../serve";
import { isLoopback } from "../settings";
import { DAY, iso, TOKEN } from "../store/folders";
import { endToken, makeAgentKey, makeToken, TOKEN_DAYS_AT_MOST } from "../store/tokens";
import { addressKey, triesOf } from "../throttle";
import { proven } from "../yours/proof";
import { own, withSession } from "../yours/shared";
import { tokensOf } from "../yours/tokens";
import { type ApprovalKind, type ApprovalRequest, type Gate, overPlainHttp } from "./gate";
import { nameKey } from "./mark";
import { hasControlOrBidi, rejectBearer } from "./welcome";

/** OW13: an approval request is good for ten minutes. */
export const APPROVAL_MINUTES = 10;
/** OW13: at most ten waiting requests per non-socket address, ten thousand in all. */
const APPROVALS_PER_ADDRESS = 10;
const APPROVALS_AT_MOST = 10_000;
/** OW13: poll interval in seconds; polling sooner answers `429 approval.slow_down`. */
export const APPROVAL_POLL_SECONDS = 5;
/** OW13: five wrong confirmation codes end the request (`410 approval.ended`). */
const WRONG_CODES_MAX = 5;
/** OW13: unambiguous 32-character alphabet for the 8-character confirmation code (`XXXX-XXXX`). */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** OW14: default permissions for `login` (and `key` if omitted). */
const DEFAULT_PERMISSIONS = ["atom.get", "atom.list"];
/** A32: default token lifetime in days. */
const DEFAULT_DAYS = 90;

/** OW14: permissions never granted to a key requested off-socket. */
export function isOffSocketForbidden(permission: string): boolean {
  return (
    permission === "flow.run" ||
    permission.startsWith("vault.") ||
    permission === "changes.read" ||
    permission === "app.grant" ||
    permission === "atom.share" ||
    permission.startsWith("system.")
  );
}

function generateCode(): { raw: string; formatted: string } {
  let raw = "";
  for (let i = 0; i < 8; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return { raw, formatted: `${raw.slice(0, 4)}-${raw.slice(4)}` };
}

function pruneApprovals(gate: Gate, now = Date.now()): void {
  for (const [digest, entry] of gate.approvals) {
    if (now > entry.until) gate.approvals.delete(digest);
  }
}

function checkApprovalTransport(gate: Gate, req: Request): boolean {
  rejectBearer(req);
  const onSocket = isSocketRequest(req);
  if (!onSocket && overPlainHttp(gate, req)) throw new AtomError("sign_in.way_off");
  return onSocket;
}

function validateLabel(value: unknown, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new AtomError("input.invalid", "name");
    return null;
  }
  if (typeof value !== "string") throw new AtomError("input.invalid", "name");
  const trimmed = value.trim();
  if (trimmed === "" || [...trimmed].length > 64 || hasControlOrBidi(trimmed)) {
    throw new AtomError("input.invalid", "name");
  }
  return trimmed;
}

/**
 * OW13, OW14: `POST /api/v1/approvals` — starts a pending approval request and returns
 * `{ id, secret, code, until }` once.
 */
export const createApproval = (gate: Gate): Handler => async req => {
  const onSocket = checkApprovalTransport(gate, req);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");

  const kind = body.kind;
  if (kind !== "login" && kind !== "key" && kind !== "key_list" && kind !== "key_revoke" && kind !== "agent") {
    throw new AtomError("input.invalid", "kind");
  }

  const name = kind === "agent" ? nameOf(body.name) : validateLabel(body.name, kind === "login" || kind === "key");
  const description = kind === "agent" ? descriptionOf(body.description) : undefined;
  let tokenId: Id | undefined;
  if (kind === "key_revoke") {
    if (typeof body.token_id !== "string" || body.token_id.trim() === "" || hasControlOrBidi(body.token_id)) {
      throw new AtomError("input.invalid", "token_id");
    }
    tokenId = body.token_id.trim();
  }

  let permissions: string[] = [];
  let atoms: Id[] | null = null;
  let days = DEFAULT_DAYS;

  if (kind === "login" || kind === "key" || kind === "agent") {
    const rawPerms = body.permissions === undefined ? DEFAULT_PERMISSIONS : body.permissions;
    let uniquePerms: string[];
    if (kind === "agent") {
      // AG2: an agent may name only `AGENT_PERMISSIONS`.
      uniquePerms = await gate.kernel.reading(tx => agentPermissionsOf(tx, rawPerms));
    } else {
      if (!Array.isArray(rawPerms) || rawPerms.length === 0 || rawPerms.length > 100) {
        throw new AtomError("input.invalid", "permissions");
      }
      uniquePerms = [];
      for (const p of rawPerms) {
        if (typeof p !== "string") throw new AtomError("input.invalid", "permissions");
        if (!uniquePerms.includes(p)) uniquePerms.push(p);
      }
      await gate.kernel.reading(async tx => {
        for (const p of uniquePerms) {
          if ((await tx.byUrn(`permission/${p}`))?.type !== "atom.permission") {
            throw new AtomError("permission.unknown", p);
          }
        }
      });
    }
    // OW14, AG16: off-socket requests are refused forbidden permissions (including `system.*`) before queuing.
    if (!onSocket) {
      for (const p of uniquePerms) {
        if (isOffSocketForbidden(p)) throw new AtomError("permission.denied", p);
      }
    }
    permissions = uniquePerms;

    if (body.atoms !== undefined && body.atoms !== null) {
      if (!Array.isArray(body.atoms) || body.atoms.length === 0 || body.atoms.length > 100) {
        throw new AtomError("input.invalid", "atoms");
      }
      const uniqueAtoms: Id[] = [];
      for (const id of body.atoms) {
        if (typeof id !== "string" || id === "" || hasControlOrBidi(id)) throw new AtomError("input.invalid", "atoms");
        if (!uniqueAtoms.includes(id)) uniqueAtoms.push(id);
      }
      atoms = uniqueAtoms;
    }

    if (body.days !== undefined) {
      if (!Number.isInteger(body.days) || (body.days as number) < 1 || (body.days as number) > TOKEN_DAYS_AT_MOST) {
        throw new AtomError("input.invalid", `days: 1 to ${TOKEN_DAYS_AT_MOST}`);
      }
      days = body.days as number;
    }
  }

  const now = Date.now();
  const addr = addressOf(req);
  const addrKey = addressKey(addr);
  if (gate.ephemeral === null) {
    pruneApprovals(gate, now);
    if (!onSocket) {
      const settings = await gate.kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc);
      gate.addresses.begin(`approval ${addrKey}`, triesOf(settings));
      let byAddr = 0;
      for (const entry of gate.approvals.values()) {
        if (!entry.onSocket && addressKey(entry.address) === addrKey && entry.state === "pending") byAddr++;
      }
      if (byAddr >= APPROVALS_PER_ADDRESS) throw new AtomError("sign_in.too_many", "60");
    }
    if (gate.approvals.size >= APPROVALS_AT_MOST) throw new AtomError("sign_in.too_many", "60");
  } else if (!onSocket) {
    const settings = await gate.kernel.reading(async tx => (await tx.byUrn("settings/sign-in"))?.doc);
    gate.addresses.begin(`approval ${addrKey}`, triesOf(settings));
  }

  const id = randomBytes(16).toString("base64url");
  const secret = randomBytes(16).toString("base64url");
  const { raw: codeRaw, formatted: code } = generateCode();
  const until = now + APPROVAL_MINUTES * 60_000;

  const entry: ApprovalRequest = {
    secretDigest: digestOf(secret),
    code: codeRaw,
    kind: kind as ApprovalKind,
    name,
    ...(description !== undefined ? { description } : {}),
    permissions,
    atoms,
    days,
    tokenId,
    onSocket,
    address: addr,
    at: iso(now),
    until,
    wrongCodes: 0,
    lastPollAt: 0,
    state: "pending",
  };
  if (gate.ephemeral !== null) {
    await gate.ephemeral.put("approval", digestOf(id), entry, until, APPROVALS_AT_MOST, now);
  } else {
    gate.approvals.set(digestOf(id), entry);
  }
  return answer({ id, secret, code, until: iso(until) }, 201);
};

/**
 * OW13: `GET /api/v1/approvals/:id` — shown on the browser's `/approve` door to the signed-in user.
 */
export const inspectApproval = (gate: Gate): Handler => async (req, { id }) => {
  const asker = await withSession(gate, req, false);
  const entry =
    gate.ephemeral !== null
      ? (await gate.ephemeral.get<ApprovalRequest>("approval", digestOf(id!)))?.data
      : gate.approvals.get(digestOf(id!));
  if (entry === undefined) throw new AtomError("atom.not_found");
  const now = Date.now();
  const displayState = entry.state === "claiming" ? "pending" : entry.state === "pending" && now > entry.until ? "ended" : entry.state;
  if (gate.ephemeral === null && entry.state === "pending" && now > entry.until) entry.state = "ended";

  // OW13: classify where the request came from as Atom saw it, never trusting a claimed name.
  let source: "socket" | "loopback_tcp" | "same_network" | "other_network";
  if (entry.onSocket) source = "socket";
  else if (isLoopback(entry.address)) source = "loopback_tcp";
  else if (addressKey(entry.address) === addressKey(addressOf(req))) source = "same_network";
  else source = "other_network";

  const { kernel } = gate;
  const resolved = await kernel.reading(async tx => {
    let displayName = entry.name;
    if (entry.kind === "key_revoke" && entry.tokenId !== undefined) {
      const tok = await own(tx, "tokens", TOKEN, asker.user, entry.tokenId);
      if (tok !== null && typeof tok.doc.label === "string") displayName = tok.doc.label;
    }
    let atoms: Array<{ id: Id; name?: string }> | null = null;
    if (entry.atoms !== null) {
      atoms = [];
      for (const atomId of entry.atoms) {
        const atom = await readable(tx, asker, await tx.get(atomId));
        atoms.push(atom === null ? { id: atomId } : { id: atomId, name: atom.name });
      }
    }
    return { displayName, atoms };
  });

  const local = isSocketRequest(req) || isLoopback(addressOf(req));
  return answer({
    id,
    kind: entry.kind,
    name: resolved.displayName,
    permissions: entry.permissions,
    atoms: resolved.atoms,
    days: entry.days,
    source,
    platform: process.platform,
    local,
    at: entry.at,
    until: iso(entry.until),
    ends: iso(now + entry.days * DAY),
    state: displayState,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.tokenId !== undefined ? { token_id: entry.tokenId } : {}),
  });
};

/**
 * OW13, OW14: `POST /api/v1/approvals/:id/allow` — verifies the confirmation code (`verify`)
 * and A27 proof, then performs the requested action and stores the one-time result for polling.
 */
export const allowApproval = (gate: Gate): Handler => async (req, { id }) => {
  const { kernel } = gate;
  const asker = await withSession(gate, req, true);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const digest = digestOf(id!);

  // OW13: normalize typed code (case-insensitive, optional dash), count wrong tries under A15, end at 5.
  const verify = typeof body.verify === "string" ? body.verify.trim().toUpperCase().replace(/-/g, "") : "";
  const { settings, byUser } = await kernel.reading(async tx => ({
    settings: (await tx.byUrn("settings/sign-in"))?.doc,
    byUser: await nameKey(gate, req, (await tx.get(asker.user))?.name ?? asker.user, asker.user, tx),
  }));
  const tries = triesOf(settings);
  const byAddress = `address ${addressKey(addressOf(req))}`;

  if (gate.ephemeral !== null) {
    // CL9: Phase 1 — row-locked `SELECT ... FOR UPDATE` check of state + confirmation code + wrongCodes increment.
    const checked = await gate.ephemeral.mutate<ApprovalRequest, { status: "not_found" | "ended" | "wrong_code" | "wrong_code_ended" | "ok" }>(
      "approval",
      digest,
      Date.now(),
      current => {
        if (current === null) return { action: "keep", result: { status: "not_found" } };
        const e = current.data;
        if (e.state !== "pending" || Date.now() > e.until) {
          return { action: "keep", result: { status: "ended" } };
        }
        if (!same(verify, e.code)) {
          const nextWrong = e.wrongCodes + 1;
          const ended = nextWrong >= WRONG_CODES_MAX;
          const updated: ApprovalRequest = { ...e, wrongCodes: nextWrong, state: ended ? "ended" : "pending" };
          return { action: "set", data: updated, expiresAt: current.expiresAt, result: { status: ended ? "wrong_code_ended" : "wrong_code" } };
        }
        return { action: "keep", result: { status: "ok" } };
      },
    );
    if (checked.status === "not_found") throw new AtomError("atom.not_found");
    if (checked.status === "wrong_code" || checked.status === "wrong_code_ended") {
      gate.addresses.begin(byAddress, tries);
      gate.names.begin(byUser, tries);
      throw new AtomError(checked.status === "wrong_code_ended" ? "approval.ended" : "approval.wrong_code");
    }
    if (checked.status === "ended") {
      throw new AtomError("approval.ended");
    }

    // OW13: approving asks A27 proof (after code matched, so a typo never spends a proof ticket).
    await proven(gate, req, asker.user, body);

    // CL9: Phase 2 — atomically claim `pending -> claiming` under `SELECT ... FOR UPDATE` so at most one
    // replica across the cluster mints a bearer token for this approval request.
    const claimed = await gate.ephemeral.mutate<ApprovalRequest, ApprovalRequest | null>("approval", digest, Date.now(), current => {
      if (current === null || current.data.state !== "pending" || Date.now() > current.data.until) {
        return { action: "keep", result: null };
      }
      const next: ApprovalRequest = { ...current.data, state: "claiming" };
      return { action: "set", data: next, expiresAt: current.expiresAt, result: next };
    });
    if (claimed === null) throw new AtomError("approval.ended");

    let result: Record<string, unknown>;
    try {
      const userName = await kernel.reading(async tx => (await tx.get(asker.user))?.name ?? "");
      result = await executeApprovalAction(kernel, asker, userName, claimed);
    } catch (error) {
      // Revert `claiming -> pending` if action failed (e.g. unreadable scoped atom or missing token) without minting.
      await gate.ephemeral
        .mutate<ApprovalRequest, void>("approval", digest, Date.now(), current => {
          if (current !== null && current.data.state === "claiming") {
            return { action: "set", data: { ...current.data, state: "pending" }, expiresAt: current.expiresAt, result: undefined };
          }
          return { action: "keep", result: undefined };
        })
        .catch(() => {});
      throw error;
    }

    // CL9: Phase 3 — record `approved` + one-time result atomically under `SELECT ... FOR UPDATE`.
    await gate.ephemeral.mutate<ApprovalRequest, void>("approval", digest, Date.now(), current => {
      if (current === null) return { action: "keep", result: undefined };
      const next: ApprovalRequest = { ...current.data, state: "approved", result };
      return { action: "set", data: next, expiresAt: current.expiresAt, result: undefined };
    });
    logApprovalOutcome(gate, claimed.kind, result);
    return answer({ allowed: true });
  }

  const entry = gate.approvals.get(digest);
  if (entry === undefined) throw new AtomError("atom.not_found");
  if (entry.state !== "pending") throw new AtomError("approval.ended");
  if (Date.now() > entry.until) {
    entry.state = "ended";
    throw new AtomError("approval.ended");
  }

  if (!same(verify, entry.code)) {
    gate.addresses.begin(byAddress, tries);
    gate.names.begin(byUser, tries);
    entry.wrongCodes++;
    if (entry.wrongCodes >= WRONG_CODES_MAX) {
      entry.state = "ended";
      throw new AtomError("approval.ended");
    }
    throw new AtomError("approval.wrong_code");
  }

  // OW13: approving asks A27 proof (after code matched, so a typo never spends a proof ticket).
  await proven(gate, req, asker.user, body);

  // Re-check state after async proof verification and claim synchronously before async execution
  // so two concurrent POSTs cannot both mint bearer tokens.
  if (entry.state !== "pending") throw new AtomError("approval.ended");
  if (Date.now() > entry.until) {
    entry.state = "ended";
    throw new AtomError("approval.ended");
  }
  entry.state = "claiming";

  let result: Record<string, unknown>;
  try {
    const userName = await kernel.reading(async tx => (await tx.get(asker.user))?.name ?? "");
    result = await executeApprovalAction(kernel, asker, userName, entry);
  } catch (error) {
    if (entry.state === "claiming") entry.state = "pending";
    throw error;
  }

  entry.result = result;
  entry.state = "approved";
  // Commit succeeded — log metadata-only IDs (never names or secrets).
  logApprovalOutcome(gate, entry.kind, result);
  return answer({ allowed: true });
};

function logApprovalOutcome(gate: Gate, kind: ApprovalKind, result: Record<string, unknown>): void {
  if (kind === "login" || kind === "key") {
    if (typeof result.id === "string") gate.log?.info(`key created: id=${result.id}`);
  } else if (kind === "agent") {
    const agentObj = result.agent as { id?: unknown } | undefined;
    if (typeof agentObj?.id === "string") {
      gate.log?.info(`agent created: id=${agentObj.id}`);
      if (typeof result.id === "string") gate.log?.info(`agent key created: agent=${agentObj.id} id=${result.id}`);
    }
  } else if (kind === "key_revoke") {
    if (result.ended === 1 && typeof result.id === "string") gate.log?.info(`key revoked: id=${result.id}`);
  }
}

async function executeApprovalAction(
  kernel: Gate["kernel"],
  asker: Awaited<ReturnType<typeof withSession>>,
  userName: string,
  entry: ApprovalRequest,
): Promise<Record<string, unknown>> {
  return writingAs(kernel, asker, async (tx): Promise<Record<string, unknown>> => {
    // OW14, AG16: enforce off-socket permission caps uniformly on allow for login, key, and agent.
    if ((entry.kind === "login" || entry.kind === "key" || entry.kind === "agent") && !entry.onSocket) {
      for (const p of entry.permissions) {
        if (isOffSocketForbidden(p)) throw new AtomError("permission.denied", p);
      }
    }
    if (entry.kind === "login" || entry.kind === "key") {
      if (entry.atoms !== null) {
        for (const atomId of entry.atoms) {
          if ((await readable(tx, asker, await tx.get(atomId))) === null) throw new AtomError("atom.not_found");
        }
      }
      const { token, atom } = await makeToken(tx, asker.user, {
        label: entry.name!,
        permissions: entry.permissions,
        atoms: entry.atoms,
        days: entry.days,
      });
      return {
        status: "approved",
        user: { id: asker.user, name: userName },
        token,
        id: atom.id,
        name: entry.name,
        permissions: entry.permissions,
        atoms: entry.atoms,
        ends: atom.doc.ends,
      };
    }
    if (entry.kind === "agent") {
      // AG1, AG2, AG4, AG5, AG16: create the agent and its first key atomically in one transaction.
      const now = Date.now();
      const spec = await newAgentSpec(
        tx,
        asker,
        {
          name: entry.name,
          ...(entry.description ? { description: entry.description } : {}),
          permissions: entry.permissions,
          ...(entry.atoms !== null ? { atoms: entry.atoms } : {}),
          until: iso(now + entry.days * DAY),
        },
        now,
      );
      const agent = await makeAgent(tx, asker.user, spec);
      const { token, atom: keyAtom } = await makeAgentKey(tx, asker.user, agent, {
        label: spec.label,
        permissions: spec.permissions,
        atoms: spec.atoms,
        days: entry.days,
      });
      return {
        status: "approved",
        user: { id: asker.user, name: userName },
        agent: {
          id: agent.id,
          name: spec.label,
          permissions: spec.permissions,
          atoms: spec.atoms,
          until: agent.doc.until,
        },
        token,
        id: keyAtom.id,
        name: spec.label,
        permissions: spec.permissions,
        atoms: spec.atoms,
        ends: keyAtom.doc.ends,
      };
    }
    if (entry.kind === "key_list") {
      return {
        status: "approved",
        user: { id: asker.user, name: userName },
        tokens: await tokensOf(tx, asker.user),
      };
    }
    // key_revoke
    const tok = await own(tx, "tokens", TOKEN, asker.user, entry.tokenId!);
    if (tok === null) throw new AtomError("atom.not_found");
    const ended = (await endToken(tx, tok, "ended by its user")) ? 1 : 0;
    return {
      status: "approved",
      user: { id: asker.user, name: userName },
      ended,
      id: entry.tokenId,
    };
  });
}

/** OW13: `POST /api/v1/approvals/:id/deny` — denies a waiting request immediately. */
export const denyApproval = (gate: Gate): Handler => async (req, { id }) => {
  await withSession(gate, req, true);
  await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  const digest = digestOf(id!);
  if (gate.ephemeral !== null) {
    const status = await gate.ephemeral.mutate<ApprovalRequest, "ok" | "not_found" | "ended">("approval", digest, Date.now(), current => {
      if (current === null) return { action: "keep", result: "not_found" };
      if (current.data.state !== "pending" || Date.now() > current.data.until) {
        return { action: "keep", result: "ended" };
      }
      return { action: "set", data: { ...current.data, state: "denied" }, expiresAt: current.expiresAt, result: "ok" };
    });
    if (status === "not_found") throw new AtomError("atom.not_found");
    if (status === "ended") throw new AtomError("approval.ended");
    return answer({ denied: true });
  }
  const entry = gate.approvals.get(digest);
  if (entry === undefined) throw new AtomError("atom.not_found");
  if (entry.state !== "pending") throw new AtomError("approval.ended");
  if (Date.now() > entry.until) {
    entry.state = "ended";
    throw new AtomError("approval.ended");
  }
  entry.state = "denied";
  return answer({ denied: true });
};

/**
 * OW13: `POST /api/v1/approvals/:id/poll` — called by the waiting program with its 128-bit `secret`.
 * Delivers an approved result once, enforces the 5-second poll interval (`429 approval.slow_down`),
 * and reports `403 approval.denied` or `410 approval.ended`.
 */
export const pollApproval = (gate: Gate): Handler => async (req, { id }) => {
  const onSocket = checkApprovalTransport(gate, req);
  const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
  if (typeof body.secret !== "string" || body.secret === "") throw new AtomError("atom.not_found");

  const digest = digestOf(id!);
  const secretDigest = digestOf(body.secret);
  const now = Date.now();

  if (gate.ephemeral !== null) {
    const outcome = await gate.ephemeral.mutate<
      ApprovalRequest,
      | { kind: "not_found" }
      | { kind: "ended" }
      | { kind: "denied" }
      | { kind: "slow_down" }
      | { kind: "pending" }
      | { kind: "approved"; result: Record<string, unknown> }
    >("approval", digest, now, current => {
      if (current === null || !same(secretDigest, current.data.secretDigest)) {
        return { action: "keep", result: { kind: "not_found" } };
      }
      const e = current.data;
      // OW13, AG16: an approval requested on the profile's socket is collected over the socket only.
      if (e.onSocket && !onSocket) {
        return { action: "keep", result: { kind: "not_found" } };
      }
      if (e.state === "ended" || (e.state === "pending" && now > e.until)) {
        return { action: "delete", result: { kind: "ended" } };
      }
      if (e.state === "denied") {
        return { action: "delete", result: { kind: "denied" } };
      }
      if (e.state === "approved") {
        // CL9: atomic row-locked deletion so the bearer token is never delivered twice across replicas.
        return { action: "delete", result: { kind: "approved", result: e.result! } };
      }
      if (e.lastPollAt > 0 && now - e.lastPollAt < APPROVAL_POLL_SECONDS * 1000) {
        return { action: "keep", result: { kind: "slow_down" } };
      }
      return { action: "set", data: { ...e, lastPollAt: now }, expiresAt: current.expiresAt, result: { kind: "pending" } };
    });
    if (outcome.kind === "not_found") throw new AtomError("atom.not_found");
    if (outcome.kind === "ended") throw new AtomError("approval.ended");
    if (outcome.kind === "denied") throw new AtomError("approval.denied");
    if (outcome.kind === "slow_down") throw new AtomError("approval.slow_down", String(APPROVAL_POLL_SECONDS));
    if (outcome.kind === "approved") return answer(outcome.result, 200);
    return answer({ status: "pending", interval: APPROVAL_POLL_SECONDS }, 202);
  }

  const entry = gate.approvals.get(digest);
  if (entry === undefined || !same(secretDigest, entry.secretDigest) || (entry.onSocket && !onSocket)) {
    throw new AtomError("atom.not_found");
  }

  if (entry.state === "pending" && now > entry.until) entry.state = "ended";

  if (entry.state === "ended") {
    gate.approvals.delete(digest);
    throw new AtomError("approval.ended");
  }
  if (entry.state === "denied") {
    gate.approvals.delete(digest);
    throw new AtomError("approval.denied");
  }
  if (entry.state === "approved") {
    const result = entry.result!;
    gate.approvals.delete(digest);
    return answer(result, 200);
  }

  // Pending: enforce 5-second interval between polls.
  if (entry.lastPollAt > 0 && now - entry.lastPollAt < APPROVAL_POLL_SECONDS * 1000) {
    throw new AtomError("approval.slow_down", String(APPROVAL_POLL_SECONDS));
  }
  entry.lastPollAt = now;
  return answer({ status: "pending", interval: APPROVAL_POLL_SECONDS }, 202);
};

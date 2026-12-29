// AG9, AG10: agent reads of their own held calls (`GET /api/v1/held-calls/:id`), owner session-only
// answers (`POST /api/v1/held-calls/:id/answer`, `POST /api/v1/held-calls/answer`), and refusing
// all of an agent's waiting calls (`POST /api/v1/me/agents/:id/refuse-waiting`).

import { AtomError, type Id, type Json, type JsonObject } from "../../../contract/model";
import type { BinLimits } from "../../kernel/format14";
import type { AgentTrailLimits, Kernel, WriteTx } from "../../kernel/kernel";
import { type Asker, asAllowedAgent, askedBy, may } from "../asker";
import type { AskerOf } from "../atoms";
import { bodyOf, createAtom, moveAtom, OTHER_BODY_LIMIT, removeAtom, updateAtom } from "../changes";
import { copyAtom } from "../copy";
import type { Flows } from "../flows/pool";
import { resolveGatewayFlow, runGatewayFlow, type RunningFlow } from "../gateway/answers";
import type { Gateway } from "../gateway/written";
import { applyRunMessage } from "../runs/message";
import type { Runs } from "../runs/open";
import { runOf } from "../runs/places";
import { runIn } from "../runs/said";
import { answer, extendRequestTimeout, failure, type Handler, type Routes, STATUS } from "../serve";
import type { Gate } from "../signin/gate";
import { iso } from "../store/folders";
import { tokenEndedAt } from "../store/tokens";
import { proven } from "../yours/proof";
import { withSession } from "../yours/shared";
import { ownAgent } from "./agents";
import {
  decodeHeldArgs,
  endedHeldDoc,
  expireIfPast,
  forEachHeldCall,
  type FoundHeldCall,
  HELD_DELETE_BATCH_MAX,
  HELD_SUBTREE_COUNT_CAP,
  type HeldCalls,
  heldCallOf,
  parseHeldDoc,
  pruneEndedOfAgent,
  shownToAgent,
  shownToOwner,
} from "./held";
import { stoppedAt } from "./kept";
import { intersectScope } from "./scope";
import { stopAgent } from "./stop";
import { stillStands } from "../store/standing";

export interface HeldRoutesAt {
  gate: Gate;
  askerOf: AskerOf;
  gateway: Gateway;
  flows: Flows;
  runs: Runs;
  flowSeconds: number;
  heldCalls: HeldCalls;
  agentTrailLimits?: AgentTrailLimits;
  binLimits?: BinLimits;
}

/** AG9: read one held call for an agent (shared by REST `GET /api/v1/held-calls/:id`, MCP `held_call_get`, and `held-call://<id>`). */
export async function readHeldCallForAgent(kernel: Kernel, asker: Asker, id: Id, now: number): Promise<FoundHeldCall | null> {
  if (asker.agent === undefined) return null;
  const pre = await kernel.reading(tx => heldCallOf(tx, id));
  if (pre === null || pre.owner !== asker.agent.owner || pre.doc.agent !== asker.agent.id) return null;
  const found = await expireIfPast(kernel, id, now);
  if (found === null || found.owner !== asker.agent.owner || found.doc.agent !== asker.agent.id) return null;
  return found;
}

function parseAnswerChoice(body: JsonObject, allowedKeys: readonly string[]): "allow" | "refuse" {
  for (const key of Object.keys(body)) {
    if (!allowedKeys.includes(key)) throw new AtomError("input.invalid", "unknown field");
  }
  if (body.answer !== "allow" && body.answer !== "refuse") {
    throw new AtomError("input.invalid", "answer: allow or refuse");
  }
  return body.answer;
}

type AnswerOutcome =
  | { kind: "ok"; body: JsonObject }
  | { kind: "not_found" }
  | { kind: "ended"; body?: JsonObject }
  | { kind: "stale"; body: JsonObject }
  | { kind: "sign_in_again" };

/** AG10: execute one answer (`allow` or `refuse`) on one held call id, atomically serialized via CAS. */
async function executeOneAnswer(
  at: HeldRoutesAt,
  req: Request,
  asker: Asker,
  id: Id,
  choice: "allow" | "refuse",
  deleteProof: { proven: boolean; agentId?: Id },
): Promise<AnswerOutcome> {
  const { gate, gateway, flows, runs, flowSeconds, heldCalls } = at;
  const { kernel } = gate;

  if (choice === "refuse") {
    // Outermost tx has `ws.by === null` so expiry writes by nobody (C3) while owner refusal passes `asker.user`.
    return await kernel.transaction(async tx => {
      await stillStands(tx, asker);
      const now = heldCalls.now();
      const found = await heldCallOf(tx, id);
      if (found === null || found.owner !== asker.user) return { kind: "not_found" as const };
      if (found.doc.state !== "waiting") return { kind: "ended" as const, body: shownToOwner(found) };
      const until = Date.parse(found.doc.until);
      if (!Number.isNaN(until) && until <= now) {
        const expAtom = await tx.update(found.atom.id, {
          doc: endedHeldDoc(found.atom.doc, "expired", now),
          expecting: found.atom.revision,
        });
        await pruneEndedOfAgent(tx, found.owner, found.doc.agent, now);
        const expDoc = parseHeldDoc(expAtom)!;
        return { kind: "ended" as const, body: shownToOwner({ ...found, atom: expAtom, doc: expDoc }) };
      }
      const nextAtom = await tx.update(
        found.atom.id,
        {
          doc: endedHeldDoc(found.atom.doc, "not_allowed", now),
          expecting: found.atom.revision,
        },
        asker.user,
      );
      await pruneEndedOfAgent(tx, found.owner, found.doc.agent, now);
      return { kind: "ok" as const, body: shownToOwner({ ...found, atom: nextAtom, doc: parseHeldDoc(nextAtom)! }) };
    });
  }

  // ---- Allow path (AG10) ----
  // Transaction 1: CAS `waiting -> allowing`, verify standing, check staleness, and execute writes atomically
  // in a savepoint (or commit `allowing` for a flow run to start in Transaction 2 outside any write).
  type Tx1Result =
    | AnswerOutcome
    | { kind: "sent_message"; body: JsonObject; runAtom: import("../../../contract/model").Atom }
    | {
        kind: "start_run";
        owner: Id;
        agentId: Id;
        agentAsker: Asker;
        resolved: RunningFlow;
        host: string;
        pathname: string;
        method: string;
        query: Record<string, string>;
        params: JsonObject;
      };

  const tx1: Tx1Result = await kernel.transaction(async (tx: WriteTx): Promise<Tx1Result> => {
    await stillStands(tx, asker);
    const now = heldCalls.now();
    const found = await heldCallOf(tx, id);
    if (found === null || found.owner !== asker.user) return { kind: "not_found" };
    if (found.doc.state !== "waiting") return { kind: "ended", body: shownToOwner(found) };

    const until = Date.parse(found.doc.until);
    if (!Number.isNaN(until) && until <= now) {
      const expAtom = await tx.update(found.atom.id, {
        doc: endedHeldDoc(found.atom.doc, "expired", now),
        expecting: found.atom.revision,
      });
      await pruneEndedOfAgent(tx, found.owner, found.doc.agent, now);
      return { kind: "ended", body: shownToOwner({ ...found, atom: expAtom, doc: parseHeldDoc(expAtom)! }) };
    }

    if (found.doc.action === "delete") {
      if (!deleteProof.proven || (deleteProof.agentId !== undefined && deleteProof.agentId !== found.doc.agent)) {
        return { kind: "sign_in_again" };
      }
    }

    // Re-check agent and owner standing at the moment of allow (AG2, AG11).
    const ownerAtom = await tx.get(found.owner);
    if (ownerAtom === null || ownerAtom.doc.off === true) {
      await stopAgent(tx, found.agent, found.owner, null, "its owner was switched off", now);
      const after = await heldCallOf(tx, id);
      return { kind: "ended", ...(after !== null ? { body: shownToOwner(after) } : {}) };
    }
    const agentStopped = stoppedAt(found.agent, now);
    if (agentStopped !== null) {
      // Idempotent on `written`; always ensures any straggler waiting call of a stopped agent is ended.
      await stopAgent(tx, found.agent, found.owner, null, "its time ended", now);
      const after = await heldCallOf(tx, id);
      return { kind: "ended", ...(after !== null ? { body: shownToOwner(after) } : {}) };
    }

    // Move waiting -> allowing (CAS on revision).
    const allowingAtom = await tx.update(
      found.atom.id,
      {
        doc: { ...found.atom.doc, state: "allowing", allowing_at: iso(now), allowing_by: asker.user },
        expecting: found.atom.revision,
      },
      asker.user,
    );

    const markEnd = async (outcome: "done" | "stale" | "failed", extra: { failure?: string; result?: JsonObject } = {}) => {
      const doneAtom = await tx.update(allowingAtom.id, { doc: endedHeldDoc(allowingAtom.doc, outcome, now, extra), expecting: allowingAtom.revision }, asker.user);
      await pruneEndedOfAgent(tx, found.owner, found.doc.agent, now);
      return shownToOwner({ ...found, atom: doneAtom, doc: parseHeldDoc(doneAtom)! });
    };

    // AG2: if the submitting key was individually revoked or expired meanwhile, refuse execution cleanly.
    if (found.doc.scope.token !== "") {
      const keyAtom = await tx.get(found.doc.scope.token);
      if (keyAtom === null || tokenEndedAt(keyAtom, now) !== null) {
        return { kind: "ok", body: await markEnd("failed", { failure: "token.ended" }) };
      }
    }

    // Build replay asker: intersects submitting key scope with agent's CURRENT scope; always recorded as agent (AG3, AG10, AG12).
    const scope = await intersectScope(tx, found.doc.scope, found.agent);
    const agentAsker = asAllowedAgent(found.owner, found.doc.agent, scope, asker.user);

    let args: JsonObject;
    try {
      args = decodeHeldArgs(found.doc);
    } catch {
      return { kind: "ok", body: await markEnd("failed", { failure: "input.invalid" }) };
    }

    const snap = found.doc.snapshot;

    if (found.doc.action === "create") {
      const parentId = String(snap.parent_id);
      const parent = await tx.get(parentId);
      if (
        parent === null ||
        parent.revision !== Number(snap.parent_revision) ||
        (snap.parent_path !== undefined && parent.path.join("/") !== String(snap.parent_path))
      ) {
        return { kind: "stale", body: await markEnd("stale") };
      }
      if (typeof args.copy_from === "string") {
        const sourceId = String(snap.source_id);
        const source = await tx.get(sourceId);
        const summary = source === null ? null : await tx.subtreeSummary(sourceId, HELD_SUBTREE_COUNT_CAP);
        if (
          source === null ||
          summary === null ||
          source.revision !== Number(snap.source_revision) ||
          (snap.source_path !== undefined && source.path.join("/") !== String(snap.source_path)) ||
          summary.count !== Number(snap.source_count) ||
          summary.more !== Boolean(snap.source_more) ||
          summary.newestChange !== Number(snap.source_newest_change)
        ) {
          return { kind: "stale", body: await markEnd("stale") };
        }
        try {
          const made = await tx.transaction(async subTx => {
            const copyBody: JsonObject = {
              parent_id: parentId,
              ...(typeof args.name === "string" ? { name: args.name } : {}),
            };
            const res = await copyAtom(subTx, agentAsker, gateway, args.copy_from as Id, copyBody, undefined, { now, limits: at.agentTrailLimits });
            if ("status" in res) throw new AtomError("store.failed", "allowed copy must not re-hold");
            return res;
          }, askedBy(agentAsker));
          return { kind: "ok", body: await markEnd("done", { result: { id: made.id } }) };
        } catch (error) {
          if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
            return { kind: "ok", body: await markEnd("failed", { failure: error.code }) };
          }
          throw error;
        }
      }
      try {
        const made = await tx.transaction(async subTx => {
          const res = await createAtom(subTx, agentAsker, gateway, args, undefined, { now, limits: at.agentTrailLimits });
          if ("status" in res) throw new AtomError("store.failed", "allowed create must not re-hold");
          return res;
        }, askedBy(agentAsker));
        return { kind: "ok", body: await markEnd("done", { result: { id: made.id } }) };
      } catch (error) {
        if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
          return { kind: "ok", body: await markEnd("failed", { failure: error.code }) };
        }
        throw error;
      }
    }

    if (found.doc.action === "update") {
      const atomId = String(snap.atom_id);
      const atom = await tx.get(atomId);
      if (atom === null || atom.revision !== Number(snap.revision) || (snap.path !== undefined && atom.path.join("/") !== String(snap.path))) {
        return { kind: "stale", body: await markEnd("stale") };
      }
      const expecting = typeof args.expecting === "number" ? args.expecting : atom.revision;
      try {
        const updated = await tx.transaction(async subTx => {
          const res = await updateAtom(subTx, agentAsker, gateway, atomId, args, expecting, undefined, { now, limits: at.agentTrailLimits });
          if ("status" in res) throw new AtomError("store.failed", "allowed update must not re-hold");
          return res;
        }, askedBy(agentAsker));
        return { kind: "ok", body: await markEnd("done", { result: { id: updated.id, revision: updated.revision } }) };
      } catch (error) {
        if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
          return { kind: "ok", body: await markEnd("failed", { failure: error.code }) };
        }
        throw error;
      }
    }

    if (found.doc.action === "move") {
      const atomId = String(snap.atom_id);
      const toParent = String(snap.to_parent);
      const fromParent = snap.from_parent === null ? null : String(snap.from_parent);
      const atom = await tx.get(atomId);
      const to = await tx.get(toParent);
      const checkSubtree = snap.descendants !== undefined && snap.newest_change !== undefined;
      const summary = atom !== null && checkSubtree ? await tx.subtreeSummary(atomId, HELD_SUBTREE_COUNT_CAP) : null;
      if (
        atom === null ||
        to === null ||
        atom.revision !== Number(snap.atom_revision) ||
        atom.parent_id !== fromParent ||
        (snap.from_path !== undefined && atom.path.join("/") !== String(snap.from_path)) ||
        to.revision !== Number(snap.to_revision) ||
        (snap.to_path !== undefined && to.path.join("/") !== String(snap.to_path)) ||
        (checkSubtree &&
          (summary === null ||
            summary.count !== Number(snap.descendants) ||
            summary.more !== Boolean(snap.descendants_more) ||
            summary.newestChange !== Number(snap.newest_change)))
      ) {
        return { kind: "stale", body: await markEnd("stale") };
      }
      try {
        const moved = await tx.transaction(async subTx => {
          const res = await moveAtom(subTx, agentAsker, gateway, atomId, { parent_id: toParent }, undefined, { now, limits: at.agentTrailLimits });
          if ("status" in res) throw new AtomError("store.failed", "allowed move must not re-hold");
          return res;
        }, askedBy(agentAsker));
        return { kind: "ok", body: await markEnd("done", { result: { id: moved.id, parent_id: moved.parent_id } }) };
      } catch (error) {
        if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
          return { kind: "ok", body: await markEnd("failed", { failure: error.code }) };
        }
        throw error;
      }
    }

    if (found.doc.action === "delete") {
      const atomId = String(snap.atom_id);
      const atom = await tx.get(atomId);
      const summary = atom === null ? null : await tx.subtreeSummary(atomId, HELD_SUBTREE_COUNT_CAP);
      if (
        atom === null ||
        summary === null ||
        atom.revision !== Number(snap.revision) ||
        (snap.path !== undefined && atom.path.join("/") !== String(snap.path)) ||
        summary.count !== Number(snap.count) ||
        summary.more !== Boolean(snap.more) ||
        summary.newestChange !== Number(snap.newest_change)
      ) {
        return { kind: "stale", body: await markEnd("stale") };
      }
      try {
        const removed = await tx.transaction(async subTx => {
          const res = await removeAtom(subTx, agentAsker, atomId, undefined, { now, limits: at.agentTrailLimits }, { binLimits: at.binLimits });
          if ("status" in res) throw new AtomError("store.failed", "allowed delete must not re-hold");
          return res;
        }, askedBy(agentAsker));
        return { kind: "ok", body: await markEnd("done", { result: { removed: removed.removed, bin: removed.bin } }) };
      } catch (error) {
        if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
          return { kind: "ok", body: await markEnd("failed", { failure: error.code }) };
        }
        throw error;
      }
    }

    if (found.doc.action === "message") {
      const runId = String(snap.run_id);
      const foundRun = await runOf(tx, runId);
      const run = foundRun === null ? null : runIn(foundRun.run);
      if (
        foundRun === null ||
        run === null ||
        foundRun.run.revision !== Number(snap.run_revision) ||
        run.leg !== Number(snap.run_leg) ||
        run.version !== String(snap.version) ||
        run.digest !== String(snap.digest) ||
        run.file !== String(snap.file) ||
        run.flow !== String(snap.flow)
      ) {
        return { kind: "stale", body: await markEnd("stale") };
      }
      const msgName = String(args.name);
      const keyDigest = String(args.key_digest);
      const data = args.data as Json | undefined;
      try {
        const applied = await tx.transaction(
          subTx => applyRunMessage(subTx, agentAsker, runId, { name: msgName, keyDigest, ...(data === undefined ? {} : { data }) }, now),
          askedBy(agentAsker),
        );
        const body = await markEnd("done", { result: { run: { id: runId }, leg: applied.leg } });
        return { kind: "sent_message", body, runAtom: applied.atom };
      } catch (error) {
        if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
          return { kind: "ok", body: await markEnd("failed", { failure: error.code }) };
        }
        throw error;
      }
    }

    // `action === "run"` (flow run): validate & compare snapshot inside Tx 1, keep `allowing`, start outside write tx!
    const host = String(args.host);
    const pathname = String(args.pathname);
    const method = String(args.method);
    const query = (typeof args.query === "object" && args.query !== null && !Array.isArray(args.query) ? args.query : {}) as Record<string, string>;
    const params = (typeof args.params === "object" && args.params !== null && !Array.isArray(args.params) ? args.params : {}) as JsonObject;
    const addressId = String(snap.address_id);
    const addr = await tx.get(addressId);
    if (addr === null || addr.revision !== Number(snap.address_revision)) {
      return { kind: "stale", body: await markEnd("stale") };
    }
    // Check agent's current `address.open` permission first (AG2), before staleness of the resolved flow version/digest.
    if (!(await may(tx, agentAsker, "address.open", addr.id))) {
      return { kind: "ok", body: await markEnd("failed", { failure: "permission.denied" }) };
    }
    let resolved: RunningFlow | { refusal: "method.unknown"; allow: string };
    try {
      resolved = await resolveGatewayFlow(tx, gateway.names, agentAsker, host, pathname, method);
    } catch (error) {
      if (error instanceof AtomError && error.code === "address.unknown") {
        // Address still exists and agent may open it, so flow/version/archive resolution changed or disappeared -> stale!
        return { kind: "stale", body: await markEnd("stale") };
      }
      if (error instanceof AtomError && (STATUS[error.code] ?? 500) < 500) {
        return { kind: "ok", body: await markEnd("failed", { failure: error.code }) };
      }
      throw error;
    }
    if (
      "refusal" in resolved ||
      resolved.atom !== addressId ||
      resolved.ran.entry !== String(snap.entry_id) ||
      resolved.ran.version !== String(snap.version) ||
      resolved.ran.digest !== String(snap.digest) ||
      resolved.ran.file !== String(snap.file) ||
      resolved.ran.flow !== String(snap.flow)
    ) {
      return { kind: "stale", body: await markEnd("stale") };
    }

    return {
      kind: "start_run",
      owner: found.owner,
      agentId: found.doc.agent,
      agentAsker,
      resolved,
      host,
      pathname,
      method,
      query,
      params,
    };
  });

  if (tx1.kind === "sent_message") {
    runs.wrote(tx1.runAtom);
    return { kind: "ok", body: tx1.body };
  }
  if (tx1.kind !== "start_run") {
    return tx1;
  }

  // Test hook for probing exact interleaving between Tx 1 (`allowing`) and Tx 2 (`started`) (e.g., 5-minute `lost`).
  if (heldCalls.beforeStartRun !== undefined) {
    await heldCalls.beforeStartRun(id);
  }

  // Transaction 2 (AG10): CAS `allowing -> started`. Refuses if no longer `allowing` (so a `lost` call NEVER starts!).
  const claimed = await kernel.transaction(async tx => {
    const live = await heldCallOf(tx, id);
    if (live === null || live.owner !== asker.user) return { ok: false as const, body: undefined };
    if (live.doc.state !== "allowing") return { ok: false as const, body: shownToOwner(live) };
    const startedAtom = await tx.update(
      live.atom.id,
      { doc: { ...live.atom.doc, state: "started", started_at: iso(heldCalls.now()) }, expecting: live.atom.revision },
      asker.user,
    );
    return { ok: true as const, atom: startedAtom };
  });

  if (!claimed.ok) {
    return { kind: "ended", ...(claimed.body !== undefined ? { body: claimed.body } : {}) };
  }

  // Execute the flow OUTSIDE any store write transaction (AG10, GW12, F10).
  let outcome: "done" | "failed" = "done";
  let failureCode: string | undefined;
  let result: JsonObject | undefined;
  try {
    const exec = await runGatewayFlow(
      { kernel, names: gateway.names, flows, runs, flowSeconds },
      tx1.agentAsker,
      tx1.host,
      tx1.pathname,
      tx1.method,
      tx1.resolved,
      tx1.query,
      tx1.params,
      seconds => extendRequestTimeout(req, seconds),
    );
    if (exec.kind === "waiting") {
      result = { run: { id: exec.runId } };
    } else if (exec.kind === "unkept") {
      outcome = "failed";
      failureCode = exec.why === "too_many" ? "run.too_many" : "flow.failed";
    } else {
      switch (exec.outcome.kind) {
        case "value":
        case "nothing":
          outcome = "done";
          break;
        case "refused":
          outcome = "failed";
          failureCode = "flow.refused";
          break;
        case "timeout":
          outcome = "failed";
          failureCode = "flow.timeout";
          break;
        case "busy":
          outcome = "failed";
          failureCode = "flow.busy";
          break;
        case "files.busy":
          outcome = "failed";
          failureCode = "files.busy";
          break;
        case "files.no_space":
          outcome = "failed";
          failureCode = "files.no_space";
          break;
        case "gone":
          outcome = "failed";
          failureCode = "address.unknown";
          break;
        case "unknown":
        case "unloadable":
          outcome = "failed";
          failureCode = "flow.unloadable";
          break;
        case "failed":
          outcome = "failed";
          failureCode = "flow.failed";
          break;
      }
    }
  } catch (error) {
    outcome = "failed";
    failureCode = error instanceof AtomError ? error.code : "flow.failed";
  }

  // Transaction 3: record final outcome (`started -> ended`) so the agent learns it.
  const finalBody = await kernel.transaction(async tx => {
    const now = heldCalls.now();
    const live = await heldCallOf(tx, id);
    if (live === null) return { id, state: "ended", outcome, ...(failureCode ? { failure: failureCode } : {}), ...(result ? { result } : {}) };
    if (live.doc.state === "ended") return shownToOwner(live);
    const doneAtom = await tx.update(
      live.atom.id,
      { doc: endedHeldDoc(live.atom.doc, outcome, now, { failure: failureCode, result }), expecting: live.atom.revision },
      asker.user,
    );
    await pruneEndedOfAgent(tx, live.owner, live.doc.agent, now);
    return shownToOwner({ ...live, atom: doneAtom, doc: parseHeldDoc(doneAtom)! });
  });

  return { kind: "ok", body: finalBody };
}

/** AG9, AG10: HTTP routes for held calls and `refuse-waiting`. */
export function heldCallRoutes(at: HeldRoutesAt): Routes {
  const { gate, askerOf, heldCalls } = at;
  const { kernel } = gate;

  /** AG9: `GET /api/v1/held-calls/:id` — agent reads its own (state & outcome only); owner in session reads theirs; all others `404`. */
  const getHeldCall: Handler = async (req, { id }) => {
    const asker = await askerOf(req);
    const now = heldCalls.now();
    if (asker.agent !== undefined) {
      const found = await readHeldCallForAgent(kernel, asker, id!, now);
      return found === null ? failure("atom.not_found") : answer(shownToAgent(found));
    }
    if (asker.how === "session") {
      const pre = await kernel.reading(tx => heldCallOf(tx, id!));
      if (pre === null || pre.owner !== asker.user) return failure("atom.not_found");
      const found = await expireIfPast(kernel, id!, now);
      if (found === null || found.owner !== asker.user) return failure("atom.not_found");
      return answer(shownToOwner(found));
    }
    return failure("atom.not_found");
  };

  /** AG10: `POST /api/v1/held-calls/:id/answer` — owner session only; fresh proof for allowing a delete. */
  const answerSingle: Handler = async (req, { id }) => {
    const asker = await withSession(gate, req, true);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const choice = parseAnswerChoice(body, ["answer", "current", "code", "proof"]);

    // Pre-read ownership before expiring or asking fresh proof so foreign/invalid/ended calls never touch state or burn proof.
    const rawPre = await kernel.reading(tx => heldCallOf(tx, id!));
    if (rawPre === null || rawPre.owner !== asker.user) return failure("atom.not_found");
    const pre = await expireIfPast(kernel, id!, heldCalls.now());
    if (pre === null || pre.owner !== asker.user) return failure("atom.not_found");
    if (pre.doc.state !== "waiting") return failure("held_call.ended");

    let deleteProven = false;
    if (choice === "allow" && pre.doc.action === "delete") {
      await proven(gate, req, asker.user, body);
      deleteProven = true;
    }

    const res = await executeOneAnswer(at, req, asker, id!, choice, { proven: deleteProven, agentId: pre.doc.agent });
    switch (res.kind) {
      case "ok":
        return answer(res.body);
      case "not_found":
        return failure("atom.not_found");
      case "ended":
        return failure("held_call.ended");
      case "stale":
        return failure("held_call.stale");
      case "sign_in_again":
        return failure("sign_in.again");
    }
  };

  /**
   * AG10: `POST /api/v1/held-calls/answer` — batch answer (1 to 10 ids). One fresh proof allows
   * up to 10 held deletes of ONE agent answered together; each is asked and done or refused on its own.
   */
  const answerBatch: Handler = async req => {
    const asker = await withSession(gate, req, true);
    const body = await bodyOf(req, OTHER_BODY_LIMIT, "request.too_large");
    const choice = parseAnswerChoice(body, ["ids", "answer", "current", "code", "proof"]);

    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > HELD_DELETE_BATCH_MAX) {
      throw new AtomError("input.invalid", `ids: a list of 1 to ${HELD_DELETE_BATCH_MAX} held call ids`);
    }
    const ids: Id[] = [];
    const seen = new Set<string>();
    for (const raw of body.ids) {
      if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) {
        throw new AtomError("input.invalid", "ids: unique non-empty held call ids");
      }
      seen.add(raw);
      ids.push(raw);
    }

    // Pre-read to determine if fresh proof is needed and enforce single-agent delete batch rule (AG10).
    let deleteAgentId: Id | undefined;
    let hasDelete = false;
    if (choice === "allow") {
      const now = heldCalls.now();
      await kernel.reading(async tx => {
        for (const id of ids) {
          const found = await heldCallOf(tx, id);
          if (found === null || found.owner !== asker.user) continue;
          const until = Date.parse(found.doc.until);
          if (found.doc.state === "waiting" && !Number.isNaN(until) && until > now && found.doc.action === "delete") {
            hasDelete = true;
            if (deleteAgentId === undefined) deleteAgentId = found.doc.agent;
            else if (deleteAgentId !== found.doc.agent) {
              throw new AtomError("input.invalid", "one proof allows held deletes of one agent at a time");
            }
          }
        }
      });
    }

    let deleteProven = false;
    if (hasDelete) {
      await proven(gate, req, asker.user, body);
      deleteProven = true;
    }

    const results: JsonObject[] = [];
    for (const id of ids) {
      const res = await executeOneAnswer(at, req, asker, id, choice, { proven: deleteProven, agentId: deleteAgentId });
      switch (res.kind) {
        case "ok":
          results.push(res.body);
          break;
        case "not_found":
          results.push({ id, error: "atom.not_found" });
          break;
        case "ended":
          results.push({ id, error: "held_call.ended", ...(res.body !== undefined ? { state: res.body.state, outcome: res.body.outcome } : {}) });
          break;
        case "stale":
          results.push({ id, error: "held_call.stale", state: "ended", outcome: "stale" });
          break;
        case "sign_in_again":
          results.push({ id, error: "sign_in.again" });
          break;
      }
    }
    return answer({ results });
  };

  /** AG10: `POST /api/v1/me/agents/:id/refuse-waiting` — refuses all of one agent's waiting held calls, no proof needed. */
  const refuseWaiting: Handler = async (req, { id }) => {
    const asker = await withSession(gate, req, true);
    const refused = await kernel.transaction(async tx => {
      await stillStands(tx, asker);
      const now = heldCalls.now();
      const agent = await ownAgent(tx, asker, id!);
      const waiting: Array<{ id: Id; doc: JsonObject; revision: number; expired: boolean }> = [];
      await forEachHeldCall(tx, asker.user, (atom, doc) => {
        if (doc.agent !== agent.id || doc.state !== "waiting") return;
        const until = Date.parse(doc.until);
        waiting.push({ id: atom.id, doc: atom.doc, revision: atom.revision, expired: !Number.isNaN(until) && until <= now });
      });
      let count = 0;
      for (const item of waiting) {
        if (item.expired) {
          // Expired: end by nobody (C3).
          await tx.update(item.id, { doc: endedHeldDoc(item.doc, "expired", now), expecting: item.revision });
        } else {
          await tx.update(item.id, { doc: endedHeldDoc(item.doc, "not_allowed", now), expecting: item.revision }, asker.user);
          count++;
        }
      }
      if (waiting.length > 0) await pruneEndedOfAgent(tx, asker.user, agent.id, now);
      return count;
    });
    return answer({ refused });
  };

  return {
    "/api/v1/held-calls/answer": { POST: answerBatch },
    "/api/v1/held-calls/:id": { GET: getHeldCall },
    "/api/v1/held-calls/:id/answer": { POST: answerSingle },
    "/api/v1/me/agents/:id/refuse-waiting": { POST: refuseWaiting },
  };
}
